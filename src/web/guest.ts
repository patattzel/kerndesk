import { checkSupport, createKernel, opfsAvailable } from "unkernel/web";
import desktopScript from "../guest/desktop.sh?raw";

export type Session = { storageId: string; name: string; sso: boolean };

export async function boot(session: Session, log: (line: string) => void, onDiskError: (error: unknown) => void) {
  if (!crossOriginIsolated) throw new Error("Open KernDesk on HTTPS or localhost with cross-origin isolation.");
  const support = await checkSupport();
  if (!support.ok) throw new Error(support.problems.join("; "));
  const canvas = document.createElement("canvas");
  const gl = canvas.getContext("webgl2");
  if (!gl) throw new Error("This desktop requires WebGL2.");
  gl.getExtension("WEBGL_lose_context")?.loseContext();
  const gpu = (navigator as Navigator & { gpu?: { requestAdapter(): Promise<unknown> } }).gpu;
  const vulkan = Boolean(await gpu?.requestAdapter().catch(() => null));
  const backend = await opfsAvailable() ? "opfs" : "idb";
  const vm = await createKernel({
    worker: true,
    cpus: 2,
    memoryMiB: 768,
    distro: new URL("/distros/debian.erofs", location.origin).href,
    display: { width: 1024, height: 640 },
    gl: { eager: true },
    gpu: true,
    vk: vulkan,
    disks: [{ kind: "data", template: "bundled", name: `kerndesk-debian-${session.storageId}`, backend, mode: "persistent" }],
    net: {
      kind: "net",
      backend: {
        kind: "wisp",
        servers: [],
        routes: { "packages.kerndesk.test": `${location.origin}/packages/debian` },
      },
    },
    log,
    onDiskError: (_index, error) => onDiskError(error),
  });
  return { vm, vulkan, backend, desktopScript };
}
