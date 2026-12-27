import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { catalog, isAppId, isAction } from "../src/server/catalog-data.js";
import { change, state } from "../src/server/catalog.js";

function profile(t: TestContext) {
  const home = mkdtempSync(join(tmpdir(), "kerndesk-apps-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  return home;
}

test("catalog shortcuts are opt-in, independent and idempotent across profiles", t => {
  const a = profile(t);
  const b = profile(t);
  assert.deepEqual(catalog.map(app => app.id), ["hype", "omacharts", "omafeed", "omadesign"]);
  for (const { id } of catalog) {
    assert.equal(state(a, id), "available");
    change(a, id, "add");
    change(a, id, "add");
    assert.equal(state(a, id), "added");
    assert.equal(state(b, id), "available");
    assert.equal(readlinkSync(join(a, ".local/share/applications/kerndesk-" + id + ".desktop")),
      "/usr/share/kerndesk/catalog/" + id + ".desktop");
    change(b, id, "add");
    change(a, id, "remove");
    change(a, id, "remove");
    assert.equal(state(a, id), "available");
    assert.equal(state(b, id), "added");
  }
});

test("custom shortcuts, unrelated links and redirected directories survive catalog changes", t => {
  const a = profile(t);
  const b = profile(t);
  change(a, "hype", "add");
  const apps = join(a, ".local/share/applications");
  const file = join(apps, "kerndesk-omafeed.desktop");
  writeFileSync(file, "custom");
  symlinkSync(file, join(apps, "kerndesk-omacharts.desktop"));
  for (const id of ["omafeed", "omacharts"] as const) {
    assert.equal(state(a, id), "conflict");
    assert.throws(() => change(a, id, "remove"));
    assert.throws(() => change(a, id, "add"));
  }
  assert.equal(readFileSync(file, "utf8"), "custom");
  symlinkSync(join(a, ".local"), join(b, ".local"));
  assert.throws(() => change(b, "hype", "remove"));
  assert.equal(state(a, "hype"), "added");
});

test("catalog accepts only known identifiers and explicit actions", () => {
  for (const input of [null, ["hype"], {}, "Hype", "hype --help", "../hype", "constructor", "list"]) {
    assert.equal(isAppId(input), false);
    assert.equal(isAction(input), false);
  }
});
