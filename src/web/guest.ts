import {
  checkSupport,
  createAudioOut,
  createKernel,
  dataDiskInfo,
  opfsAvailable,
  type AudioOut,
  type CreateKernelOptions,
  type DiskSpec,
  type VkGpuAdapter,
} from "unkernel/web";
import type { DesktopConnection, Runtime } from "./cloud-desktop.js";
import type { DesktopProfile } from "./profiles.js";

export type Session = { storageId: string; name: string; sso: boolean };

export interface BootOptions {
  profile: DesktopProfile;
  session: Session;
  runtime: Runtime;
  display?: { width: number; height: number };
  log: (line: string) => void;
  onDiskError: (error: unknown) => void;
  onAudioState?: (state: string) => void;
  connection?: DesktopConnection;
}

export function browserHasJspi(): boolean {
  const wasm = (globalThis as unknown as { WebAssembly?: { Suspending?: unknown; promising?: unknown } }).WebAssembly;
  return typeof wasm?.Suspending === "function" && typeof wasm?.promising === "function";
}

export function jspiHelpMessage(): string {
  const isEdge = /Edg\//.test(navigator.userAgent);
  if (isEdge) {
    return (
      "WebAssembly JSPI is disabled in Microsoft Edge. " +
      "Click the lock/shield icon in Edge's address bar and turn off \"Enhance your security on this site\" (or enable edge://flags/#enable-experimental-webassembly-jspi), then reload — " +
      "or set KERNDESK_EXECUTION=cloudron in /app/data/env.sh to run Omarchy on your Cloudron server."
    );
  }
  return (
    "This browser does not expose WebAssembly JSPI (WebAssembly.Suspending / WebAssembly.promising). " +
    "Use an up-to-date Chromium/Edge/Firefox/Safari browser for local execution, or set KERNDESK_EXECUTION=cloudron in /app/data/env.sh to run Omarchy on your Cloudron server."
  );
}

function detectWebGlRenderer(): { renderer: string; isSoftware: boolean } {
  const canvas = document.createElement("canvas");
  const gl = canvas.getContext("webgl2");
  if (!gl) throw new Error("This desktop requires WebGL2.");
  let renderer = "WebGL2";
  try {
    const ext = gl.getExtension("WEBGL_debug_renderer_info");
    if (ext) {
      const raw = gl.getParameter(ext.UNMASKED_RENDERER_WEBGL);
      if (typeof raw === "string" && raw.trim()) renderer = raw.trim();
    }
  } catch {
    // ignore
  } finally {
    gl.getExtension("WEBGL_lose_context")?.loseContext();
  }
  const isSoftware = /swiftshader|llvmpipe|softpipe|microsoft basic render|warp/i.test(renderer);
  return { renderer, isSoftware };
}

export async function boot({
  profile,
  session,
  runtime,
  display,
  log,
  onDiskError,
  onAudioState,
  connection,
}: BootOptions) {
  if (!crossOriginIsolated) throw new Error("Open KernDesk on HTTPS or localhost with cross-origin isolation.");
  if (!browserHasJspi()) throw new Error(jspiHelpMessage());

  let image = profile.image;
  if (profile.missingImageMessage) {
    const exists = async (url: string) => {
      const response = await fetch(url, { method: "HEAD", cache: "no-store" });
      return response.ok && !response.headers.get("content-type")?.startsWith("text/html");
    };
    if (!(await exists(image))) {
      if (!profile.legacyImage || !(await exists(profile.legacyImage))) throw new Error(profile.missingImageMessage);
      image = profile.legacyImage;
    }
  }
  const support = await checkSupport();
  if (!support.ok) throw new Error(support.problems.join("; "));
  const { renderer: glRenderer, isSoftware: isSoftwareGpu } = detectWebGlRenderer();

  const name = `kerndesk-${profile.id}-${session.storageId}`;
  let backend: "opfs" | "idb" | "server" = "server";
  let disk: DiskSpec;
  let cloudOverlayStore: string | undefined;

  if (connection) {
    if (typeof indexedDB === "undefined") {
      throw new Error("IndexedDB is required for Cloudron-backed browser desktops.");
    }
    // Worker-compatible HttpDisk (256 KiB chunks + 4 MiB read-ahead + local IndexedDB CoW overlay).
    // URL is lease-scoped so stale overlays from crashed/other-device sessions are dropped cleanly,
    // and CloudOverlaySyncer commits only changed 4 KiB blocks atomically to Cloudron.
    cloudOverlayStore = `kerndesk-cloud-${session.storageId}`;
    disk = {
      kind: "http",
      url: connection.diskImageUrl(),
      persist: cloudOverlayStore,
      chunkSize: 262144,
    };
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

  // Hyprland/Openbox render via WebGL2 (virgl); only allocate a WebGPU Vulkan device when explicitly requested (?vk=1).
  const wantVulkan = new URLSearchParams(location.search).get("vk") === "1";
  let adapter: VkGpuAdapter | null = null;
  let device: Awaited<ReturnType<VkGpuAdapter["requestDevice"]>> | undefined;
  if (wantVulkan) {
    const gpu = (navigator as unknown as { gpu?: { requestAdapter(): Promise<VkGpuAdapter | null> } }).gpu;
    adapter = (await gpu?.requestAdapter().catch(() => null)) ?? null;
    const limits = adapter?.limits as Record<string, unknown> | undefined;
    const requiredLimits: Record<string, number> = {};
    for (const key in limits) {
      const value = limits[key];
      if (typeof value === "number") requiredLimits[key] = value;
    }
    device = await adapter
      ?.requestDevice({
        requiredFeatures: [...adapter.features],
        requiredLimits,
      })
      .catch(error => {
        log(`[host] WebGPU is unavailable: ${String(error)}`);
        return undefined;
      });
  }

  let audio: AudioOut | undefined;
  try {
    audio = createAudioOut({
      onChange: state => onAudioState?.(state),
    });
  } catch {
    audio = undefined;
  }

  const wsProto = location.protocol === "https:" ? "wss:" : "ws:";
  const wispServers = runtime.wisp ? [`${wsProto}//${location.host}/ws/desktop/wisp`] : [];
  const routes = Object.fromEntries(
    Object.entries(profile.packageRoutes).map(([host, path]) => [host, new URL(path, location.origin).href])
  );

  const hwThreads = navigator.hardwareConcurrency || 2;
  // On <=2-core hosts, 1 vCPU avoids SMP spinlock contention and leaves a host core for WebGL2/UI/OPFS.
  const cpus = hwThreads <= 2 ? 1 : Math.min(4, Math.floor(hwThreads / 2));

  const options: CreateKernelOptions = {
    cpus,
    memoryMiB: 1536,
    memoryFallbackMiB: [1024, 768],
    distro: new URL(image, location.origin).href,
    display: display ?? { width: 1024, height: 640 },
    gl: { eager: true },
    gpu: true,
    vk: device ? { adapter: adapter ?? undefined, device } : false,
    va: true,
    ...(audio ? { sound: audio } : {}),
    disks: [disk],
    net: {
      kind: "net",
      backend: {
        kind: "wisp",
        servers: wispServers,
        routes,
      },
    },
    log,
    onDiskError: (_index, error) => onDiskError(error),
  };

  log(`[host] Booting ${cpus} vCPU (${cpus > 1 ? "SMP" : "UP"} worker), GL: ${glRenderer}${device ? " + WebGPU" : ""}`);
  const vm = await createKernel({ ...options, worker: true, shared: cpus > 1 }).catch(error => {
    device?.destroy();
    audio?.close?.();
    throw error;
  });
  void vm.exited.then(() => {
    device?.destroy();
    audio?.close?.();
  });
  const vmDisks = "disks" in vm && Array.isArray(vm.disks) ? (vm.disks as { persistent?: boolean; notice?: string }[]) : undefined;
  return {
    vm,
    backend,
    audio,
    cloudOverlayStore,
    cpus,
    glRenderer,
    isSoftwareGpu,
    localDisk: vmDisks?.[0],
  };
}
