import { symlinkSync, readlinkSync, unlinkSync, readFileSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import assert from "node:assert/strict";
import test from "node:test";

const session = readFileSync("scripts/kerndesk-user-session.sh", "utf8");

test("Studio follows the viewport and does not force the stream into manual mode", () => {
  assert.match(session, /^export SELKIES_ENABLE_RESIZE=true$/m);
  assert.doesNotMatch(session, /^export SELKIES_MANUAL_(WIDTH|HEIGHT|RESOLUTION)=/m);
  assert.match(session, /^export SELKIES_WAYLAND_SOCKET_INDEX=1$/m);
});

test("v3 desktop migration keeps local edits and deletions, upgrades stock defaults once", () => {
  const home = mkdtempSync(join(tmpdir(), "kerndesk-config-"));
  try {
    const stock = "waybar/dock.jsonc";
    const current = join(home, ".config", stock);
    const custom = join(home, ".config/waybar/dock.css");
    const version = join(home, ".kerndesk-skel-version");
    mkdirSync(dirname(current), { recursive: true });
    writeFileSync(version, "3\n");
    writeFileSync(custom, "/* custom */");
    // Use a fixture digest so the test does not depend on Git history.
    writeFileSync(current, "abc");
    const script = session.slice(session.indexOf("# Only replace pristine"), session.indexOf("# Default Bash prompt"))
      .replace(/update_default waybar\/dock\.jsonc [0-9a-f]{64}/,
        "update_default waybar/dock.jsonc ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad")
      .replaceAll("/usr/share/kerndesk/skel", "container/skel");
    const run = () => execFileSync("bash", ["-euc", script], {
      env: { ...process.env, HOME: home, SKEL_VER_FILE: version },
    });
    run();
    assert.equal(readFileSync(current, "utf8"), readFileSync("container/skel/.config/" + stock, "utf8"));
    assert.equal(readFileSync(custom, "utf8"), "/* custom */");
    assert.equal(readFileSync(version, "utf8").trim(), "6");
    assert.throws(() => readFileSync(join(home, ".config/labwc/rc.xml")), { code: "ENOENT" });
    writeFileSync(current, "abc");
    run();
    assert.equal(readFileSync(current, "utf8"), "abc");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("launcher cleanup archives only pristine shortcuts and respects restored entries", () => {
  const home = mkdtempSync(join(tmpdir(), "kerndesk-launch-"));
  try {
    const stock = join(home, "stock");
    const apps = join(home, "applications");
    for (const path of [stock, apps]) {
      mkdirSync(path);
      writeFileSync(join(path, "Amap.desktop"), "stock");
      writeFileSync(join(path, "Basecamp.desktop"), "stock");
    }
    writeFileSync(join(apps, "Basecamp.desktop"), "custom");
    writeFileSync(join(apps, "Notes.desktop"), "user");
    const monitor = "Activity Monitor.desktop";
    writeFileSync(join(stock, monitor), "Exec=btop\nX-Omarchy-Titlebar-Icon=btop-logo\n");
    writeFileSync(join(apps, monitor), "Exec=btop\n");
    const script = session.slice(session.indexOf("# Per-user desktop entries"), session.indexOf("# Apply the user"))
      .replaceAll("/etc/skel/.local/share/applications", stock);
    const run = () => execFileSync("bash", ["-euc", script], {
      env: { ...process.env, HOME: home, XDG_DATA_HOME: home },
    });
    run();
    assert.equal(readFileSync(join(home, "kerndesk/stock-launchers", monitor), "utf8"), "Exec=btop\n");
    writeFileSync(join(apps, monitor), "Exec=btop\n");
    run();
    assert.equal(readFileSync(join(apps, monitor), "utf8"), "Exec=btop\n");
    assert.equal(readFileSync(join(home, "kerndesk/stock-launchers/Amap.desktop"), "utf8"), "stock");
    assert.throws(() => readFileSync(join(apps, "Amap.desktop")), {code:"ENOENT"});
    assert.equal(readFileSync(join(apps, "Basecamp.desktop"), "utf8"), "custom");
    assert.equal(readFileSync(join(apps, "Notes.desktop"), "utf8"), "user");
    writeFileSync(join(apps, "Amap.desktop"), "stock");
    run();
    assert.equal(readFileSync(join(apps, "Amap.desktop"), "utf8"), "stock");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("a v4 profile upgrades stock Waybar files for CSS-only theme changes", () => {
  const home = mkdtempSync(join(tmpdir(), "kerndesk-panel-"));
  try {
    const folder = join(home, ".config/waybar");
    mkdirSync(folder, { recursive: true });
    const version = join(home, ".kerndesk-skel-version");
    writeFileSync(version, "4\n");
    const names = ["dock.jsonc", "config.jsonc"];
    for (const name of names) {
      const supplied = readFileSync("container/skel/.config/waybar/" + name, "utf8");
      assert.equal(JSON.parse(supplied).reload_style_on_change, true);
      writeFileSync(join(folder, name), supplied.replace('  "reload_style_on_change": true,\n', ""));
    }
    const script = session.slice(session.indexOf("# Only replace pristine"), session.indexOf("# Default Bash prompt"))
      .replaceAll("/usr/share/kerndesk/skel", "container/skel");
    execFileSync("bash", ["-euc", script], {
      env: { ...process.env, HOME: home, SKEL_VER_FILE: version },
    });
    assert.equal(readFileSync(version, "utf8").trim(), "6");
    for (const name of names) {
      assert.equal(JSON.parse(readFileSync(join(folder, name), "utf8")).reload_style_on_change, true);
    }
    assert.doesNotMatch(readFileSync("scripts/kerndesk-apply-theme.sh", "utf8"), /^\s*pkill.*waybar/m);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("Neovim follows the user's theme and retains custom configuration", () => {
  const home = mkdtempSync(join(tmpdir(), "kerndesk-nvim-"));
  try {
    const plugin = join(home, ".config/nvim/lua/plugins/theme.lua");
    const theme = join(home, ".config/omarchy/current/theme/neovim.lua");
    mkdirSync(dirname(plugin), { recursive: true });
    mkdirSync(dirname(theme), { recursive: true });
    const source = readFileSync("scripts/kerndesk-apply-theme.sh", "utf8");
    const script = source.slice(source.indexOf("# The Arch skeleton"), source.indexOf("# Persist resolved"));
    const apply = () => execFileSync("bash", ["-euc", script], { env: { ...process.env, HOME: home } });
    const stock = "/etc/skel/.local/state/omarchy/current/theme/neovim.lua";
    symlinkSync(stock, plugin);
    apply();
    assert.equal(readlinkSync(plugin), stock);
    writeFileSync(theme, "return {}");
    apply();
    assert.equal(readFileSync(plugin, "utf8"), "return {}");
    unlinkSync(plugin);
    symlinkSync("my-theme.lua", plugin);
    apply();
    assert.equal(readlinkSync(plugin), "my-theme.lua");
    unlinkSync(plugin);
    writeFileSync(plugin, "custom");
    apply();
    assert.equal(readFileSync(plugin, "utf8"), "custom");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("the terminal fits btop on stock profiles and keeps custom sizes", () => {
  const home = mkdtempSync(join(tmpdir(), "kerndesk-foot-"));
  try {
    const config = join(home, ".config/foot/foot.ini");
    const version = join(home, ".kerndesk-skel-version");
    mkdirSync(dirname(config), { recursive: true });
    const stock = readFileSync("container/skel/.config/foot/foot.ini", "utf8");
    assert.match(stock, /^initial-window-size-chars=90x25$/m);
    const script = session.slice(session.indexOf("# Only replace pristine"), session.indexOf("# Default Bash prompt"))
      .replaceAll("/usr/share/kerndesk/skel", "container/skel");
    const migrate = (input: string) => {
      writeFileSync(config, input);
      writeFileSync(version, "5\n");
      execFileSync("bash", ["-euc", script], { env: { ...process.env, HOME: home, SKEL_VER_FILE: version } });
      assert.equal(readFileSync(version, "utf8").trim(), "6");
      return readFileSync(config, "utf8");
    };
    assert.equal(migrate(stock.replace("initial-window-size-chars=90x25\n", "")), stock);
    const edited = stock.replace("90x25", "120x32");
    assert.equal(migrate(edited), edited);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("the compact Bash prompt applies once to stock profiles only", () => {
  const home = mkdtempSync(join(tmpdir(), "kerndesk-prompt-"));
  try {
    const skel = join(home, "default");
    const rc = join(home, ".bashrc");
    const stock = "PS1='[\\u@\\h \\W]\\$ '\n";
    writeFileSync(skel, stock);
    const script = session.slice(session.indexOf("# Default Bash prompt"), session.indexOf("# Per-user desktop entries"))
      .replace("/etc/skel/.bashrc", skel);
    const run = () => execFileSync("bash", ["-euc", script], { env: { ...process.env, HOME: home } });
    run();
    assert.throws(() => readFileSync(rc), { code: "ENOENT" });
    symlinkSync(skel, rc);
    run();
    assert.equal(readFileSync(skel, "utf8"), stock);
    unlinkSync(rc);
    writeFileSync(rc, "PS1='custom'");
    run();
    assert.equal(readFileSync(rc, "utf8"), "PS1='custom'");
    writeFileSync(rc, stock);
    run();
    run();
    const updated = readFileSync(rc, "utf8");
    assert.equal(updated.split("KernDesk:").length, 2);
    const prompt = updated.trim().split("\n").at(-1)!;
    assert.ok(prompt.includes("Terminal") && prompt.includes("\\W"));
    assert.doesNotMatch(prompt, /\\[uhH]/);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
