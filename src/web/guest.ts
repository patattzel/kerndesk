import { checkSupport, createKernel, dataDiskInfo, opfsAvailable, type VkGpuAdapter } from "unkernel/web";
import desktopScript from "../guest/desktop.sh?raw";

export type Session = { storageId: string; name: string; sso: boolean };

type DistroProfile = { id: string; image: string; desktopScript: string; packageRoutes: Record<string, string> };

export const debian: DistroProfile = {
  id: "debian",
  image: "/distros/debian.erofs",
  desktopScript,
  packageRoutes: { "packages.kerndesk.test": "/packages/debian" },
};

export async function boot(profile: DistroProfile, session: Session, log: (line: string) => void, onDiskError: (error: unknown) => void) {
  if (!crossOriginIsolated) throw new Error("Open KernDesk on HTTPS or localhost with cross-origin isolation.");
  const support = await checkSupport();
  if (!support.ok) throw new Error(support.problems.join("; "));
  const canvas = document.createElement("canvas");
  const gl = canvas.getContext("webgl2");
  if (!gl) throw new Error("This desktop requires WebGL2.");
  gl.getExtension("WEBGL_lose_context")?.loseContext();
  const name = `kerndesk-${profile.id}-${session.storageId}`;
  const canUseOpfs = await opfsAvailable();
  const [opfs, idb] = await Promise.all([
    canUseOpfs ? dataDiskInfo({ name, backend: "opfs" }) : { exists: false },
    dataDiskInfo({ name, backend: "idb" }),
  ]);
  if (opfs.exists && idb.exists) throw new Error("Two saved disks exist for this desktop. Resolve the storage conflict before booting.");
  const backend = opfs.exists || (!idb.exists && canUseOpfs) ? "opfs" : "idb";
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
  const vm = await createKernel({
    worker: true,
    cpus: 2,
    memoryMiB: 768,
    distro: new URL(profile.image, location.origin).href,
    display: { width: 1024, height: 640 },
    gl: { eager: true },
    gpu: true,
    vk: device ? { adapter: adapter ?? undefined, device } : false,
    disks: [{ kind: "data", template: "bundled", name, backend, mode: "persistent" }],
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
  }).catch(error => {
    device?.destroy();
    throw error;
  });
  void vm.exited.then(() => device?.destroy());
  return { vm, backend };
}
