import { readFile } from "node:fs/promises";

const [image, revision] = process.argv.slice(2);
if (!image || !/^[a-z0-9][a-z0-9./:_-]+@sha256:[a-f0-9]{64}$/.test(image) ||
    !revision || !/^[a-f0-9]{40}$/.test(revision)) {
  console.error("Usage: npm run cloudron:versions -- <image@sha256:digest> <source-commit>");
  process.exit(1);
}

const read = filename => readFile(new URL(filename, import.meta.url), "utf8");
const manifest = JSON.parse(await read("../CloudronManifest.json"));
const { icon, ...communityManifest } = manifest;
const date = new Date().toUTCString();

console.log(JSON.stringify({
  stable: true,
  versions: {
    [manifest.version]: {
      manifest: {
        ...communityManifest,
        description: (await read("../DESCRIPTION.md")).trim(),
        postInstallMessage: (await read("../POSTINSTALL.md")).trim(),
        iconUrl: `https://raw.githubusercontent.com/patattzel/kerndesk/${revision}/${icon}`,
        packageUrl: `https://github.com/patattzel/kerndesk/tree/${revision}`,
        packagerName: "patattzel",
        packagerUrl: "https://github.com/patattzel",
        dockerImage: image,
      },
      creationDate: date,
      ts: date,
      publishState: "published",
    },
  },
}, null, 2));
