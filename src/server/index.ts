import { fileURLToPath } from "node:url";
import { access, mkdir, readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { createApp } from "./app.js";
import { cloudronConfig } from "./auth.js";
import { backupControl, cloudronLive } from "./cloudron-backup.js";
import { legacyImage, managedImage } from "./desktop-runtime.js";
import { ManagedDisks, defaultHostedIdleMs } from "./managed-disks.js";
import { SafeWispServer } from "./safe-wisp.js";

const webRoot = fileURLToPath(new URL("../web", import.meta.url));
const config = cloudronConfig(process.env);
const localMode = process.env.KERNDESK_LOCAL === "1";
const cloudron = process.env.CLOUDRON === "1";
const mode = process.env.KERNDESK_EXECUTION ?? "browser";
if (mode !== "browser" && mode !== "cloudron") throw new Error("KERNDESK_EXECUTION must be browser or cloudron.");
const dataRoot = cloudron ? cloudronLive : process.env.KERNDESK_DATA_DIR ?? (config ? "/app/data/kerndesk" : undefined);
if (mode === "cloudron" && !dataRoot) throw new Error("Hosted mode requires KERNDESK_DATA_DIR outside Cloudron.");
if (cloudron && !config) throw new Error("Cloudron OIDC is required.");
const preferredImage = resolve(webRoot, "distros", managedImage);
const available = await access(preferredImage).then(() => true, () => false);
const image = !available && localMode ? resolve(webRoot, "distros", legacyImage) : preferredImage;
if (localMode && !available) {
  await access(resolve(webRoot, "distros", "debian.erofs"));
}
if (cloudron || mode === "cloudron") {
  await access(image).catch(() => {
    throw new Error("Build the KernDesk with-omarchy image before deploying managed desktops to Cloudron.");
  });
}

function integer(key: string, fallback: number, low: number, high: number) {
  const value = Number(process.env[key] ?? fallback);
  if (!Number.isInteger(value) || value < low || value > high) {
    throw new Error(`${key} must be an integer from ${low} to ${high}.`);
  }
  return value;
}

const hostMemoryMiB = integer("KERNDESK_HOST_MEMORY_MIB", 1280, 768, 4096);
const hostCpus = integer("KERNDESK_HOST_CPUS", 2, 1, 8);
const hostSlots = integer("KERNDESK_HOST_SLOTS", 1, 1, 16);
const hostedIdleMs = integer("KERNDESK_IDLE_TIMEOUT_MS", defaultHostedIdleMs, 30_000, 86_400_000);

if (mode === "cloudron") {
  const rawLimit = await readFile("/sys/fs/cgroup/memory.max", "utf8").catch(() => "");
  const limitBytes = /^\d+$/.test(rawLimit.trim()) ? Number(rawLimit.trim()) : 0;
  const neededBytes = (hostSlots * hostMemoryMiB + 512) * 1024 * 1024;
  if (limitBytes > 0 && neededBytes > limitBytes) {
    const limitMiB = Math.round(limitBytes / (1024 * 1024));
    console.warn(
      `[kerndesk] Warning: hosted mode (${hostSlots} slot(s) × ${hostMemoryMiB} MiB + overhead) may exceed container memory limit (${limitMiB} MiB). Increase the Cloudron app memory limit or use KERNDESK_EXECUTION=browser.`
    );
  }
}

const wisp = new SafeWispServer({
  allowPrivateNetwork: process.env.KERNDESK_ALLOW_PRIVATE_NETWORK === "1",
  log: line => console.log(line),
});
await wisp.start();

const disks = dataRoot
  ? new ManagedDisks({
      root: resolve(dataRoot),
      image,
      mode,
      memoryMiB: hostMemoryMiB,
      cpus: hostCpus,
      hostSlots,
      hostedIdleMs,
      wisp,
    })
  : undefined;
if (disks) await mkdir(disks.options.root, { recursive: true, mode: 0o700 });
const control = cloudron && disks ? await backupControl(disks) : undefined;
const port = Number(process.env.PORT ?? 3000);
const host = process.env.HOST ?? (config ? "0.0.0.0" : "127.0.0.1");
const app = createApp({ webRoot, localMode, config, disks, wisp });
const server = app.listen(port, host, () => console.log(`KernDesk listening on ${host}:${port}`));
let closing = false;
async function shutdown() {
  if (closing) return;
  closing = true;
  server.close();
  control?.close();
  await disks?.close();
  await wisp.close();
  server.closeAllConnections();
}
process.on("SIGTERM", () => void shutdown());
process.on("SIGINT", () => void shutdown());
