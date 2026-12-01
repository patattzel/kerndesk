import { checkSupport, createKernel, dataDiskInfo, opfsAvailable, type CreateKernelOptions, type DiskSpec, type VkGpuAdapter } from "unkernel/web";
import { CloudDisk, type DesktopConnection } from "./cloud-desktop.js";
import type { DesktopProfile } from "./profiles.js";

export type Session = { storageId: string; name: string; sso: boolean };

export async function boot(profile: DesktopProfile, session: Session, log: (line: string) => void, onDiskError: (error: unknown) => void, connection?: DesktopConnection) {
  if (!crossOriginIsolated) throw new Error("Open KernDesk on HTTPS or localhost with cross-origin isolation.");
  let image = profile.image;
  if (profile.missingImageMessage) {
    const exists = async (url: string) => {
      const response = await fetch(url, { method: "HEAD", cache: "no-store" });
      return response.ok && !response.headers.get("content-type")?.startsWith("text/html");
    };
    if (!await exists(image)) {
      if (!profile.legacyImage || !await exists(profile.legacyImage)) throw new Error(profile.missingImageMessage);
      image = profile.legacyImage;
    }
  }
  const support = await checkSupport();
  if (!support.ok) throw new Error(support.problems.join("; "));
  const canvas = document.createElement("canvas");
  const gl = canvas.getContext("webgl2");
  if (!gl) throw new Error("This desktop requires WebGL2.");
  gl.getExtension("WEBGL_lose_context")?.loseContext();
  const name = `kerndesk-${profile.id}-${session.storageId}`;
  let backend: "opfs" | "idb" | "server" = "server";
  let disk: DiskSpec | CloudDisk;
  if (connection) {
    disk = new CloudDisk(connection, onDiskError);
  } else {
    const canUseOpfs = await opfsAvailable();
    const [opfs, idb] = await Promise.all([
      canUseOpfs ? dataDiskInfo({ name, backend: "opfs" }) : { exists: false },
      dataDiskInfo({ name, backend: "idb" }),
    ]);
    if (opfs.exists && idb.exists) throw new Error("Two saved disks exist for this desktop. Resolve the storage conflict before booting.");
    backend = opfs.exists || (!idb.exists && canUseOpfs) ? "opfs" : "idb";
    disk = { kind: "data", template: "bundled", name, backend, mode: "persistent" };
  }
  const gpu = (navigator as unknown as { gpu?: { requestAdapter(): Promise<VkGpuAdapter | null> } }).gpu;
  const adapter = await gpu?.requestAdapter().catch(() => null);
  // The default SDK path probes external Wayland presentation on another device.
  // The KMS desktop does not use this path, and the probe can reset SwiftShader.
  const limits = adapter?.limits as Record<string, unknown> | undefined;
  const requiredLimits: Record<string, number> = {};
  for (const key in limits) {
    const value = limits[key];
    if (typeof value === "number") requiredLimits[key] = value;
  }
  const device = await adapter?.requestDevice({
    requiredFeatures: [...adapter.features], requiredLimits,
  }).catch(error => {
    log(`[host] WebGPU is unavailable: ${String(error)}`);
    return undefined;
  });
  const options: CreateKernelOptions = {
    cpus: connection ? 1 : 2,
    memoryMiB: 768,
    distro: new URL(image, location.origin).href,
    display: { width: 1024, height: 640 },
    gl: { eager: true },
    gpu: true,
    vk: device ? { adapter: adapter ?? undefined, device } : false,
    disks: [disk],
    net: {
      kind: "net",
      backend: {
        kind: "wisp",
        servers: [],
        routes: Object.fromEntries(Object.entries(profile.packageRoutes)
          .map(([host, path]) => [host, new URL(path, location.origin).href])),
      },
    },
    log,
    onDiskError: (_index, error) => onDiskError(error),
  };
  const vm = await (connection ? createKernel(options) : createKernel({ ...options, worker: true })).catch(error => {
    device?.destroy();
    throw error;
  });
  void vm.exited.then(() => device?.destroy());
  return { vm, backend, localDisk: "disks" in vm ? vm.disks[0] : undefined };
}
