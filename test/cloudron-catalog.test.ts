import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const rootDir = resolve(fileURLToPath(new URL("..", import.meta.url)));
const scriptPath = resolve(rootDir, "scripts/cloudron-versions.mjs");
const sampleDigest = "ghcr.io/patattzel/kerndesk@sha256:" + "a".repeat(64);
const sampleRevision = "b".repeat(40);

function runScript(args: string[]) {
  return execFileAsync(process.execPath, [scriptPath, ...args], { cwd: rootDir });
}

test("cloudron:verify validates repository Cloudron Community App metadata and tag matching", async () => {
  const { stdout } = await runScript(["--verify"]);
  assert.match(stdout, /Verified Cloudron Community App metadata for v\d+\.\d+\.\d+/);

  await assert.rejects(
    () => runScript(["--verify", "--tag", "v9.9.9"]),
    /must match CloudronManifest\.json version/,
  );
});

test("cloudron:changelog extracts the current version section from CHANGELOG.md", async () => {
  const { stdout } = await runScript(["--changelog"]);
  assert.match(stdout, /^-\s+\S+/m);
  assert.doesNotMatch(stdout, /^# Changelog/m);

  const v010 = await runScript(["--changelog", "0.1.0"]);
  assert.match(v010.stdout, /Omarchy 4\.5/);

  await assert.rejects(
    () => runScript(["--changelog", "9.9.9"]),
    /missing a section for version \[9\.9\.9\]/,
  );
});

test("cloudron:versions builds an inline Community App catalog, pins URLs, and preserves prior versions", async () => {
  const tempDir = await mkdtemp(join(tmpdir(), "kerndesk-catalog-"));
  const catalogPath = join(tempDir, "CloudronVersions.json");
  try {
    const manifest = JSON.parse(await readFile(resolve(rootDir, "CloudronManifest.json"), "utf8")) as { version: string };
    const { stdout } = await runScript([sampleDigest, sampleRevision]);
    const generated = JSON.parse(stdout) as {
      stable: boolean;
      versions: Record<string, { manifest: Record<string, unknown>; publishState: string; creationDate: string; ts: string }>;
    };

    assert.equal(generated.stable, true);
    const entry = generated.versions[manifest.version];
    assert(entry);
    assert.equal(entry.publishState, "published");
    assert.equal(entry.manifest.dockerImage, sampleDigest);
    assert.equal(entry.manifest.iconUrl, `https://raw.githubusercontent.com/patattzel/kerndesk/${sampleRevision}/logo.png`);
    assert.deepEqual(entry.manifest.mediaLinks, [
      `https://raw.githubusercontent.com/patattzel/kerndesk/${sampleRevision}/logo.png`,
    ]);
    assert.equal(entry.manifest.packageUrl, `https://github.com/patattzel/kerndesk/tree/${sampleRevision}`);
    assert.equal(entry.manifest.packagerName, "patattzel");
    assert.equal(entry.manifest.packagerUrl, "https://github.com/patattzel");
    assert.equal("icon" in entry.manifest, false);
    assert.equal(String(entry.manifest.description).startsWith("file://"), false);
    assert.equal(String(entry.manifest.changelog).startsWith("file://"), false);
    assert.equal(String(entry.manifest.postInstallMessage).startsWith("file://"), false);

    // Seed an existing catalog with a prior version and verify --write merges cleanly.
    const prior = {
      stable: true,
      versions: {
        "0.0.9": {
          ...entry,
          manifest: {
            ...entry.manifest,
            version: "0.0.9",
            dockerImage: "ghcr.io/patattzel/kerndesk@sha256:" + "0".repeat(64),
          },
        },
      },
    };
    await writeFile(catalogPath, JSON.stringify(prior, null, 2) + "\n", "utf8");

    await runScript([sampleDigest, sampleRevision, "--write", catalogPath]);
    const merged = JSON.parse(await readFile(catalogPath, "utf8")) as { versions: Record<string, unknown> };
    assert.deepEqual(Object.keys(merged.versions).sort(), ["0.0.9", manifest.version].sort());

    const verifyResult = await runScript(["--verify", "--catalog", catalogPath]);
    assert.match(verifyResult.stdout, /\+ CloudronVersions\.json/);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});
