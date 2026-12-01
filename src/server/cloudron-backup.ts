import { createServer, type Server } from "node:http";
import { connect } from "node:net";
import { chmod, lstat, mkdir, readdir, rename, rm } from "node:fs/promises";
import { execFile } from "node:child_process";
import { join } from "node:path";
import { promisify } from "node:util";
import { pathToFileURL } from "node:url";
import { diskFile, ownerId, type ManagedDisks } from "./managed-disks.js";

const run = promisify(execFile);
export const cloudronLive = "/var/lib/kerndesk";
export const cloudronBackup = "/app/data/kerndesk-backup";
const controlPath = (root: string) => join(root, "backup.sock");

export async function backupControl(disks: ManagedDisks): Promise<Server> {
  const path = controlPath(disks.options.root);
  await rm(path, { force: true });
  const server = createServer(async (req, res) => {
    if (req.method !== "POST" || req.url !== "/backup") {
      res.writeHead(404).end();
      return;
    }
    try {
      await disks.backup(cloudronBackup);
      res.writeHead(204).end();
    } catch (error) {
      console.error("Cloudron desktop backup:", error);
      res.writeHead(500).end("Could not checkpoint the desktop disks. See the KernDesk logs.\n");
    }
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject).listen(path, () => {
      server.removeListener("error", reject);
      resolve();
    });
  });
  await chmod(path, 0o600);
  return server;
}

async function requestBackup(root: string) {
  const connection = connect(controlPath(root));
  connection.setTimeout(600_000, () => connection.destroy(new Error("Desktop backup timed out.")));
  connection.setEncoding("utf8");
  connection.once("connect", () => connection.write("POST /backup HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\nContent-Length: 0\r\n\r\n"));
  let result = "";
  for await (const chunk of connection) result += chunk;
  if (!result.startsWith("HTTP/1.1 204 ")) throw new Error(result.split("\r\n\r\n")[1] || "Desktop backup failed.");
}

export async function restoreBackup(root: string, dump: string) {
  const pending = join(root, "restore-pending");
  const accounts = join(root, "accounts");
  const previous = join(root, "restore-previous");
  const users = await readdir(dump).catch(error => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  // A backup from a version before server storage contains no such directory.
  if (!users) return;
  await rm(pending, { recursive: true, force: true });
  await mkdir(pending, { recursive: true, mode: 0o700 });
  try {
    for (const user of users) {
      if (!ownerId.test(user)) throw new Error("Invalid account in the desktop backup.");
      const directory = join(dump, user);
      if (!(await lstat(directory)).isDirectory()) throw new Error("Invalid desktop backup account directory.");
      const source = join(directory, diskFile);
      const info = await lstat(source);
      if (!info.isFile() || info.size < 512 || info.size % 512) throw new Error("Invalid desktop backup disk.");
      const target = join(pending, user);
      await mkdir(target, { mode: 0o700 });
      await run("cp", ["--reflink=auto", "--sparse=always", source, join(target, diskFile)]);
    }
    await rm(previous, { recursive: true, force: true });
    await rename(accounts, previous).catch(error => { if (error.code !== "ENOENT") throw error; });
    try {
      await rename(pending, accounts);
    } catch (error) {
      await rename(previous, accounts).catch(() => {});
      throw error;
    }
    await rm(previous, { recursive: true, force: true });
  } finally {
    await rm(pending, { recursive: true, force: true });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.argv[2] === "backup") await requestBackup(cloudronLive);
  else if (process.argv[2] === "restore") await restoreBackup(cloudronLive, cloudronBackup);
  else throw new Error("Expected backup or restore.");
}
