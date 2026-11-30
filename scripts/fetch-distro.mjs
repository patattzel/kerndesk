import { createHash } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, rename, rm } from "node:fs/promises";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";

const release = "0.3.0-261130-3ef745b";
const checksums = {
  "debian.erofs": "3287d779063081d036e1e616ef0b41c601736ad46ad778ad048644a26eaa7450",
};
const directory = new URL("../public/distros/", import.meta.url);
await mkdir(directory, { recursive: true });

async function checksum(path) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest("hex");
}

for (const [file, expected] of Object.entries(checksums)) {
  const destination = new URL(file, directory);
  if (await checksum(destination).catch(() => null) === expected) continue;
  const temporary = new URL(`${file}.${process.pid}.part`, directory);
  try {
    const url = `https://github.com/pithings/unkernel/releases/download/v${release}/${file}`;
    const result = await fetch(url, { signal: AbortSignal.timeout(180_000) });
    if (!result.ok || !result.body) throw new Error(`${result.status} downloading ${file}`);
    await pipeline(Readable.fromWeb(result.body), createWriteStream(temporary));
    if (await checksum(temporary) !== expected) throw new Error(`Checksum mismatch for ${file}`);
    await rename(temporary, destination);
    console.log(`Verified ${file}`);
  } finally {
    await rm(temporary, { force: true });
  }
}
