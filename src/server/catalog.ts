// Executed by the spawner after dropping privileges to the desktop account.
import { spawn } from "node:child_process";
import { lstatSync, mkdirSync, readlinkSync, symlinkSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { catalog, isAction, isAppId, type AppId, type AppState } from "./catalog-data.js";

function entry(home: string, id: AppId, create = false) {
  let dir = home;
  for (const part of [".local", "share", "applications"]) {
    dir = join(dir, part);
    const stat = lstatSync(dir, { throwIfNoEntry: false });
    if (stat && !stat.isDirectory()) throw new Error("Unsafe launcher directory");
    if (!stat && create) mkdirSync(dir, { mode: 0o755 });
  }
  return { path: join(dir, `kerndesk-${id}.desktop`), target: `/usr/share/kerndesk/catalog/${id}.desktop` };
}

export function state(home: string, id: AppId): AppState {
  const { path, target } = entry(home, id);
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat) return "available";
  return stat.isSymbolicLink() && readlinkSync(path) === target ? "added" : "conflict";
}

export function change(home: string, id: AppId, action: "add" | "remove") {
  const current = state(home, id);
  if (current === "conflict") throw new Error("Custom launcher");
  const { path, target } = entry(home, id, action === "add");
  if (action === "add" && current === "available") symlinkSync(target, path);
  if (action === "remove" && current === "added") unlinkSync(path);
}

async function launch(id: AppId) {
  const child = spawn("/usr/local/bin/kerndesk-catalog-app", [id], { detached: true, stdio: "ignore" });
  // Catch early startup failures. Single-instance apps can exit successfully
  // after handing a request to an existing window.
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(resolve, 1200);
    child.once("error", reject);
    child.once("exit", code => {
      clearTimeout(timer);
      if (code === 0) resolve();
      else reject(new Error("App failed to start"));
    });
  });
  child.unref();
}

if (import.meta.main) {
  const [action, id] = process.argv.slice(2);
  const home = process.env.HOME!;
  if (process.getuid?.() === 0 || !home) throw new Error("Requires a desktop account");
  if (action !== "list") {
    if (!isAction(action) || !isAppId(id)) throw new Error("Invalid request");
    if (action === "open") {
      if (state(home, id) !== "added") throw new Error("Missing launcher");
      await launch(id);
    } else change(home, id, action);
  }
  console.log(JSON.stringify(Object.fromEntries(catalog.map(({ id }) => [id, state(home, id)]))));
}
