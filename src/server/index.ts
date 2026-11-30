import { fileURLToPath } from "node:url";
import { access } from "node:fs/promises";
import { createApp } from "./app.js";
import { cloudronConfig } from "./auth.js";

const webRoot = fileURLToPath(new URL("../web", import.meta.url));
await access(webRoot + "/distros/debian.erofs");
const config = cloudronConfig(process.env);
const localMode = process.env.KERNDESK_LOCAL === "1";
const port = Number(process.env.PORT ?? 3000);
const app = createApp({ webRoot, localMode, config });
const host = process.env.HOST ?? (config ? "0.0.0.0" : "127.0.0.1");
app.listen(port, host, () => console.log(`KernDesk listening on ${host}:${port}`));
