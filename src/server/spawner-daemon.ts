import { execFile, spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  chmodSync,
  chownSync,
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import net from "node:net";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { loadRuntimeConfig, type CompositorChoice } from "./config.js";
import {
  isValidCompositor,
  isValidStorageId,
  isValidThemeName,
  isValidWorkspaceSlug,
  MAX_FILE_BYTES,
  MAX_SPAWNER_FRAME_BYTES,
  SpawnerError,
  validateDesktopActions,
  type ActionsOptions,
  type ActionsResult,
  type DesktopAction,
  type DesktopFileEntry,
  type DesktopFileReadResult,
  type DesktopFileWriteResult,
  type ExecOptions,
  type ExecResult,
  type PtyOpenOptions,
  type PtyOpenResult,
  type ScreenshotResult,
  type SessionStatus,
  type SpawnerRequest,
  type SpawnerResponse,
  type ThemeInfo,
} from "./spawner-protocol.js";

const execFileAsync = promisify(execFile);

const MAX_BUFFERED_EXEC_OUTPUT_BYTES = 4 * 1024 * 1024; // 4 MiB per stream
const ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
const PROTECTED_ENV_KEYS = new Set(["HOME", "USER", "LOGNAME", "XDG_RUNTIME_DIR"]);

const BROWSER_ALIASES = new Set([
  "browser",
  "chromium",
  "chromium-browser",
  "chrome",
  "google-chrome",
  "google-chrome-stable",
  "brave",
  "brave-browser",
  "firefox",
  "rakazo-browser",
]);

const TERMINAL_ALIASES = new Set(["terminal", "xterm", "foot"]);
const FILE_MANAGER_ALIASES = new Set(["files", "folio", "nautilus", "thunar"]);

/**
 * Confined filesystem & workspace helper executed inside a subprocess AFTER dropping privileges
 * to `omaboxNNN` (`--no-new-privs`). Enforces lexical + realpath symlink containment inside the
 * user's home (or `~/Workspaces/<workspace>` when `workspace` is specified).
 */
const CONFINED_FS_HELPER_JS = String.raw`
const fs = require("node:fs");
const path = require("node:path");

const [op, homeDir, workspace, rawPath = "", extra = ""] = process.argv.slice(1);

function fail(code, msg) {
  process.stderr.write(msg);
  process.exit(code);
}

if (rawPath.includes("\0")) fail(40, "Invalid path containing NUL byte.");

let realHome;
try {
  realHome = fs.realpathSync(homeDir);
} catch {
  fail(44, "User home directory is not initialized.");
}

function assertInside(base, candidate) {
  if (candidate !== base && !candidate.startsWith(base + path.sep)) {
    fail(40, "Path escapes confined workspace root.");
  }
}

let realRoot = realHome;
if (workspace) {
  const wsParent = path.join(realHome, "Workspaces");
  if (fs.existsSync(wsParent)) {
    const st = fs.lstatSync(wsParent);
    if (st.isSymbolicLink() || !st.isDirectory()) fail(40, "Workspaces directory is invalid.");
  } else {
    fs.mkdirSync(wsParent, { mode: 0o700 });
  }
  const wsDir = path.join(wsParent, workspace);
  if (fs.existsSync(wsDir)) {
    const st = fs.lstatSync(wsDir);
    if (st.isSymbolicLink() || !st.isDirectory()) fail(40, "Workspace path is invalid.");
  } else {
    fs.mkdirSync(wsDir, { mode: 0o700 });
  }
  realRoot = fs.realpathSync(wsDir);
  assertInside(realHome, realRoot);
}

function verifyAncestorsInside(root, targetAbs) {
  assertInside(root, targetAbs);
  const rel = path.relative(root, targetAbs);
  if (!rel) return;
  const parts = rel.split(path.sep);
  let cur = root;
  for (const part of parts) {
    cur = path.join(cur, part);
    if (!fs.existsSync(cur)) break;
    const lst = fs.lstatSync(cur);
    if (lst.isSymbolicLink()) {
      let resolved;
      try {
        resolved = fs.realpathSync(cur);
      } catch {
        fail(40, "Broken or escaping symlink in path.");
      }
      assertInside(root, resolved);
    }
  }
}

if (op === "ensureCwd") {
  const reqCwd = rawPath.trim();
  if (!reqCwd || reqCwd === "." || reqCwd === "~") {
    process.stdout.write(realRoot);
    process.exit(0);
  }
  if (reqCwd === "/home/rakazo" || reqCwd.startsWith("/home/rakazo/")) {
    const sub = reqCwd.slice("/home/rakazo".length).replace(/^\/+/, "");
    const mapped = sub ? path.resolve(realRoot, sub) : realRoot;
    verifyAncestorsInside(realRoot, mapped);
    if (!fs.existsSync(mapped)) {
      fs.mkdirSync(mapped, { recursive: true, mode: 0o700 });
    }
    const realMapped = fs.realpathSync(mapped);
    assertInside(realRoot, realMapped);
    if (!fs.statSync(realMapped).isDirectory()) fail(40, "cwd is not a directory.");
    process.stdout.write(realMapped);
    process.exit(0);
  }
  if (reqCwd.startsWith("~/")) {
    const sub = reqCwd.slice(2);
    const mapped = path.resolve(realHome, sub);
    verifyAncestorsInside(realHome, mapped);
    if (!fs.existsSync(mapped)) fail(44, "Working directory does not exist.");
    const realMapped = fs.realpathSync(mapped);
    assertInside(workspace ? realRoot : realHome, realMapped);
    if (!fs.statSync(realMapped).isDirectory()) fail(40, "cwd is not a directory.");
    process.stdout.write(realMapped);
    process.exit(0);
  }
  if (!path.isAbsolute(reqCwd)) {
    const mapped = path.resolve(realRoot, reqCwd);
    verifyAncestorsInside(realRoot, mapped);
    if (!fs.existsSync(mapped)) fail(44, "Working directory does not exist.");
    const realMapped = fs.realpathSync(mapped);
    assertInside(realRoot, realMapped);
    if (!fs.statSync(realMapped).isDirectory()) fail(40, "cwd is not a directory.");
    process.stdout.write(realMapped);
    process.exit(0);
  }
  // Absolute path: when X-Kerndesk-Workspace is set, confine to realRoot; otherwise allow readable directories.
  if (!fs.existsSync(reqCwd)) fail(44, "Working directory does not exist.");
  const realAbs = fs.realpathSync(reqCwd);
  if (workspace) {
    assertInside(realRoot, realAbs);
  }
  if (!fs.statSync(realAbs).isDirectory()) fail(40, "cwd is not a directory.");
  process.stdout.write(realAbs);
  process.exit(0);
}

const cleanRel = rawPath.replace(/^\/+/, "");
const targetAbs = cleanRel && cleanRel !== "." ? path.resolve(realRoot, cleanRel) : realRoot;
verifyAncestorsInside(realRoot, targetAbs);
const normalizedRel = targetAbs === realRoot ? "" : path.relative(realRoot, targetAbs).split(path.sep).join("/");

if (op === "list") {
  if (!fs.existsSync(targetAbs)) fail(44, "Directory not found.");
  const realDir = fs.realpathSync(targetAbs);
  assertInside(realRoot, realDir);
  const st = fs.statSync(realDir);
  if (!st.isDirectory()) fail(40, "Target path is not a directory.");
  const dirents = fs.readdirSync(realDir, { withFileTypes: true });
  const items = [];
  for (const d of dirents) {
    if (d.isSymbolicLink()) continue;
    const childAbs = path.join(realDir, d.name);
    let cst;
    try {
      cst = fs.lstatSync(childAbs);
    } catch {
      continue;
    }
    if (cst.isSymbolicLink()) continue;
    if (!cst.isFile() && !cst.isDirectory()) continue;
    const childRel = normalizedRel ? normalizedRel + "/" + d.name : d.name;
    const entry = {
      name: d.name,
      path: childRel,
      kind: cst.isDirectory() ? "dir" : "file",
      size: cst.size,
      mtimeMs: Math.round(cst.mtimeMs),
    };
    if (cst.isFile() && (cst.mode & 0o100) !== 0) {
      entry.executable = true;
    }
    items.push(entry);
  }
  items.sort((a, b) => a.path.localeCompare(b.path));
  process.stdout.write(JSON.stringify(items));
  process.exit(0);
}

if (op === "read") {
  if (!normalizedRel) fail(40, "File path is required.");
  if (!fs.existsSync(targetAbs)) fail(44, "File not found.");
  const lst = fs.lstatSync(targetAbs);
  if (lst.isSymbolicLink()) {
    const resolved = fs.realpathSync(targetAbs);
    assertInside(realRoot, resolved);
  }
  const realFile = fs.realpathSync(targetAbs);
  assertInside(realRoot, realFile);
  const st = fs.statSync(realFile);
  if (!st.isFile()) fail(40, "Target is not a regular file.");
  const maxBytes = Number.parseInt(extra, 10);
  if (Number.isFinite(maxBytes) && maxBytes >= 0 && st.size > maxBytes) {
    fail(43, "File exceeds maxBytes limit (" + maxBytes + " bytes).");
  }
  const buf = fs.readFileSync(realFile);
  const header = JSON.stringify({
    path: normalizedRel,
    size: buf.length,
    executable: (st.mode & 0o100) !== 0,
  });
  process.stdout.write(header + "\n");
  process.stdout.write(buf);
  process.exit(0);
}

if (op === "write") {
  if (!normalizedRel) fail(40, "File path is required.");
  const executable = extra === "1";
  const parentAbs = path.dirname(targetAbs);
  const relParent = path.relative(realRoot, parentAbs);
  if (relParent && relParent !== ".") {
    let cur = realRoot;
    for (const part of relParent.split(path.sep)) {
      cur = path.join(cur, part);
      if (fs.existsSync(cur)) {
        const lst = fs.lstatSync(cur);
        if (lst.isSymbolicLink()) {
          const resolved = fs.realpathSync(cur);
          assertInside(realRoot, resolved);
        } else if (!lst.isDirectory()) {
          fail(40, "Parent component is not a directory.");
        }
      } else {
        fs.mkdirSync(cur, { mode: 0o700 });
      }
    }
  }
  const realParent = fs.realpathSync(parentAbs);
  assertInside(realRoot, realParent);
  const finalTarget = path.join(realParent, path.basename(targetAbs));
  if (fs.existsSync(finalTarget)) {
    const lst = fs.lstatSync(finalTarget);
    if (lst.isSymbolicLink() || lst.isDirectory()) {
      fail(40, "Cannot overwrite directory or symlink.");
    }
  }
  const chunks = [];
  process.stdin.on("data", chunk => chunks.push(chunk));
  process.stdin.on("end", () => {
    const buf = Buffer.concat(chunks);
    const mode = executable ? 0o700 : 0o600;
    const tmp = path.join(realParent, ".kerndesk-write-" + process.pid + "-" + Math.random().toString(16).slice(2));
    fs.writeFileSync(tmp, buf, { mode });
    fs.chmodSync(tmp, mode);
    fs.renameSync(tmp, finalTarget);
    process.stdout.write(JSON.stringify({ ok: true, path: normalizedRel, bytes: buf.length }));
    process.exit(0);
  });
} else {
  fail(40, "Unknown fs helper op.");
}
`;

/**
 * Single-client Python PTY Unix-socket bridge run unprivileged as `omaboxNNN`.
 * Output from PTY -> socket is raw bytes.
 * Input from socket -> PTY uses 5-byte frames: `[kind:u8][length:u32be][payload]`
 *   - `kind == 0`: write `payload` to PTY stdin
 *   - `kind == 1` (`length == 4`): `[cols:u16be][rows:u16be]` -> `TIOCSWINSZ` resize
 */
const PYTHON_PTY_HELPER = String.raw`
import fcntl, os, pty, select, signal, socket, struct, sys, termios

sock_path, cwd, cols_s, rows_s = sys.argv[1], sys.argv[2], int(sys.argv[3]), int(sys.argv[4])
MAX_FRAME = 1048576

try:
    os.unlink(sock_path)
except FileNotFoundError:
    pass

server = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
prev_umask = os.umask(0o007)
server.bind(sock_path)
os.umask(prev_umask)
server.listen(1)

sys.stdout.write("READY\n")
sys.stdout.flush()

readable, _, _ = select.select([server], [], [], 10.0)
if not readable:
    server.close()
    try:
        os.unlink(sock_path)
    except OSError:
        pass
    sys.exit(0)

conn, _ = server.accept()
server.close()
try:
    os.unlink(sock_path)
except OSError:
    pass

master_fd, slave_fd = pty.openpty()
fcntl.ioctl(master_fd, termios.TIOCSWINSZ, struct.pack("HHHH", max(1, rows_s), max(1, cols_s), 0, 0))

pid = os.fork()
if pid == 0:
    conn.close()
    os.close(master_fd)
    os.setsid()
    fcntl.ioctl(slave_fd, termios.TIOCSCTTY, 0)
    os.dup2(slave_fd, 0)
    os.dup2(slave_fd, 1)
    os.dup2(slave_fd, 2)
    if slave_fd > 2:
        os.close(slave_fd)
    try:
        os.chdir(cwd)
    except OSError:
        os.chdir(os.path.expanduser("~"))
    shell = os.environ.get("SHELL") or "/bin/bash"
    if not os.path.exists(shell):
        shell = "/bin/sh"
    env = dict(os.environ)
    env["TERM"] = env.get("TERM") or "xterm-256color"
    env["COLORTERM"] = env.get("COLORTERM") or "truecolor"
    os.execvpe(shell, [shell, "-l"], env)

os.close(slave_fd)
pending = b""

def write_all(fd, data):
    view = memoryview(data)
    while view:
        written = os.write(fd, view)
        view = view[written:]

try:
    while True:
        rlist, _, _ = select.select([conn, master_fd], [], [])
        if master_fd in rlist:
            try:
                out = os.read(master_fd, 65536)
            except OSError:
                break
            if not out:
                break
            conn.sendall(out)
        if conn in rlist:
            data = conn.recv(65536)
            if not data:
                break
            pending += data
            while len(pending) >= 5:
                kind = pending[0]
                size = struct.unpack(">I", pending[1:5])[0]
                if size > MAX_FRAME:
                    raise RuntimeError("Frame too large")
                if len(pending) < 5 + size:
                    break
                payload = pending[5:5 + size]
                pending = pending[5 + size:]
                if kind == 0 and payload:
                    write_all(master_fd, payload)
                elif kind == 1 and len(payload) == 4:
                    cols, rows = struct.unpack(">HH", payload)
                    cols = max(1, min(1000, cols))
                    rows = max(1, min(1000, rows))
                    fcntl.ioctl(master_fd, termios.TIOCSWINSZ, struct.pack("HHHH", rows, cols, 0, 0))
finally:
    try:
        os.killpg(pid, signal.SIGHUP)
    except OSError:
        pass
    try:
        os.close(master_fd)
    except OSError:
        pass
    try:
        conn.close()
    except OSError:
        pass
    try:
        os.waitpid(pid, 0)
    except OSError:
        pass
`;

export interface UserSlotRecord {
  slot: number;
  uid: number;
  gid: number;
  username: string;
  home: string;
  displayName: string;
  compositor: CompositorChoice;
  theme: string;
  createdAt: string;
  lastSeenAt: string;
}

interface UsersRegistry {
  version: 1;
  users: Record<string, UserSlotRecord>;
}

interface ActiveProcess {
  record: UserSlotRecord;
  child: ChildProcess;
  socketPath: string;
  runtimeDir: string;
  compositor: CompositorChoice;
  activeCompositor?: "labwc" | "hyprland";
  theme: string;
  state: "starting" | "running" | "error";
  startedAt: string;
  error?: string;
  logLines: string[];
}

export interface SpawnerDaemonOptions {
  spawnerSocketPath: string;
  usersRegistryPath: string;
  usersRootDir: string;
  socketsRootDir: string;
  runtimeRootDir: string;
  sessionScript: string;
  applyThemeScript: string;
  themesDir: string;
  skelDirs: string[];
  allowLocal: boolean;
  maxUsers: number;
  baseUid: number;
  cloudronGid: number;
  useSetpriv: boolean;
  defaultCompositor: CompositorChoice;
  defaultTheme: string;
  framerate: number;
  videoCrf: number;
  startupTimeoutMs: number;
  /** Optional override for unit tests (defaults to `["grim", "-t", "png", "-"]`). */
  screenshotCommand?: string[];
  /** Optional override for unit tests to intercept Wayland GUI commands. */
  waylandToolEnvPath?: string;
  /** Optional Python executable override for PTY sessions. */
  pythonBin?: string;
}

function lookupGroupId(groupName: string, fallback: number): number {
  try {
    const content = readFileSync("/etc/group", "utf8");
    for (const line of content.split("\n")) {
      const parts = line.split(":");
      if (parts[0] === groupName && parts[2]) {
        const parsed = Number.parseInt(parts[2], 10);
        if (Number.isFinite(parsed)) return parsed;
      }
    }
  } catch {
    // ignore
  }
  return fallback;
}

function resolvePythonBinary(explicit?: string): string {
  if (explicit) return explicit;
  for (const candidate of ["/lsiopy/bin/python", "/usr/bin/python3", "/usr/local/bin/python3"]) {
    if (existsSync(candidate)) return candidate;
  }
  return "python3";
}

function resolveShellBinary(): string {
  for (const candidate of ["/usr/bin/bash", "/bin/bash"]) {
    if (existsSync(candidate)) return candidate;
  }
  return "/bin/sh";
}

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function isUnixSocketFile(filePath: string): boolean {
  try {
    return statSync(filePath).isSocket();
  } catch {
    return false;
  }
}

export function resolveAppWaylandDisplay(runtimeDir: string): string {
  const marker = join(runtimeDir, "app-wayland-display");
  try {
    if (existsSync(marker)) {
      const val = readFileSync(marker, "utf8").trim();
      if (val && !val.includes("/") && isUnixSocketFile(join(runtimeDir, val))) {
        return val;
      }
    }
  } catch {
    // fall through to directory scan
  }

  try {
    if (existsSync(runtimeDir)) {
      const sockets = readdirSync(runtimeDir)
        .filter(name => /^wayland-\d+$/.test(name) && isUnixSocketFile(join(runtimeDir, name)))
        .sort();
      const inner = sockets.find(name => name !== "wayland-1");
      if (inner) return inner;
      if (sockets.length > 0) return sockets[0];
    }
  } catch {
    // ignore
  }
  return "wayland-0";
}

export function parsePngDimensions(png: Buffer): { width: number; height: number } | null {
  if (png.length < 24) return null;
  // PNG signature: 89 50 4E 47 0D 0A 1A 0A, followed by 4-byte length and "IHDR"
  if (
    png[0] !== 0x89 ||
    png[1] !== 0x50 ||
    png[2] !== 0x4e ||
    png[3] !== 0x47 ||
    png[4] !== 0x0d ||
    png[5] !== 0x0a ||
    png[6] !== 0x1a ||
    png[7] !== 0x0a
  ) {
    return null;
  }
  if (png.subarray(12, 16).toString("ascii") !== "IHDR") {
    return null;
  }
  const width = png.readUInt32BE(16);
  const height = png.readUInt32BE(20);
  if (width <= 0 || height <= 0 || width > 16384 || height > 16384) {
    return null;
  }
  return { width, height };
}

function mapWtypeModifier(mod: string): string | null {
  const lower = mod.trim().toLowerCase();
  if (lower === "ctrl" || lower === "control") return "ctrl";
  if (lower === "alt" || lower === "option") return "alt";
  if (lower === "shift") return "shift";
  if (lower === "super" || lower === "meta" || lower === "cmd" || lower === "command" || lower === "win" || lower === "logo") {
    return "logo";
  }
  if (lower === "altgr") return "altgr";
  return null;
}

function mapWtypeKey(key: string): { named: boolean; value: string } {
  if (key === " ") return { named: true, value: "space" };
  const lower = key.toLowerCase();
  switch (lower) {
    case "enter":
    case "return":
      return { named: true, value: "Return" };
    case "esc":
    case "escape":
      return { named: true, value: "Escape" };
    case "tab":
      return { named: true, value: "Tab" };
    case "space":
      return { named: true, value: "space" };
    case "backspace":
      return { named: true, value: "BackSpace" };
    case "delete":
    case "del":
      return { named: true, value: "Delete" };
    case "insert":
    case "ins":
      return { named: true, value: "Insert" };
    case "home":
      return { named: true, value: "Home" };
    case "end":
      return { named: true, value: "End" };
    case "pageup":
    case "page_up":
    case "pgup":
    case "prior":
      return { named: true, value: "Prior" };
    case "pagedown":
    case "page_down":
    case "pgdn":
    case "next":
      return { named: true, value: "Next" };
    case "arrowup":
    case "up":
      return { named: true, value: "Up" };
    case "arrowdown":
    case "down":
      return { named: true, value: "Down" };
    case "arrowleft":
    case "left":
      return { named: true, value: "Left" };
    case "arrowright":
    case "right":
      return { named: true, value: "Right" };
    default:
      if (/^f([1-9]|1[0-2])$/i.test(key)) {
        return { named: true, value: key.toUpperCase() };
      }
      if ([...key].length === 1) {
        return { named: false, value: key };
      }
      return { named: true, value: key };
  }
}

export function buildWtypeKeyArgs(key: string, modifiers?: string[]): string[] {
  const mods = (modifiers ?? [])
    .map(mapWtypeModifier)
    .filter((m): m is string => m !== null);
  const mapped = mapWtypeKey(key);
  const args: string[] = [];
  for (const m of mods) {
    args.push("-M", m);
  }
  if (!mapped.named && mods.length === 0) {
    args.push("--", mapped.value);
  } else {
    args.push("-k", mapped.named ? mapped.value : mapped.value.toLowerCase());
  }
  for (let i = mods.length - 1; i >= 0; i--) {
    args.push("-m", mods[i]);
  }
  return args;
}

function resolveLaunchApplication(app: string): { bin: string; matchId: string } {
  const trimmed = app.trim();
  const lower = trimmed.toLowerCase();
  if (BROWSER_ALIASES.has(lower)) {
    return {
      bin: existsSync("/usr/local/bin/chromium") ? "/usr/local/bin/chromium" : "chromium",
      matchId: "chromium",
    };
  }
  if (TERMINAL_ALIASES.has(lower)) {
    return { bin: "foot", matchId: "foot" };
  }
  if (FILE_MANAGER_ALIASES.has(lower)) {
    return { bin: "folio", matchId: "folio" };
  }
  if (!/^[a-zA-Z0-9._-]+$/.test(trimmed)) {
    throw new SpawnerError("Invalid application executable name.", 400);
  }
  return { bin: trimmed, matchId: lower };
}

function probeUnixSocket(socketPath: string): Promise<boolean> {
  return new Promise(resolve => {
    if (!existsSync(socketPath)) {
      resolve(false);
      return;
    }
    const client = net.createConnection({ path: socketPath });
    let done = false;
    const finish = (ok: boolean) => {
      if (done) return;
      done = true;
      client.destroy();
      resolve(ok);
    };
    client.setTimeout(300, () => finish(false));
    client.on("connect", () => finish(true));
    client.on("error", () => finish(false));
  });
}

function formatThemeLabel(id: string): string {
  return id
    .split(/[-_]+/)
    .filter(Boolean)
    .map(part => part.charAt(0).toUpperCase() + part.slice(1))
    .join(" ");
}

function extractColor(content: string, patterns: RegExp[]): string | undefined {
  for (const re of patterns) {
    const match = re.exec(content);
    if (match?.[1]) {
      const raw = match[1].replace(/^0x/i, "").replace(/^#/, "");
      if (/^[0-9a-f]{6}$/i.test(raw)) return `#${raw.toLowerCase()}`;
    }
  }
  return undefined;
}

export function scanOmarchyThemes(themesDir: string): ThemeInfo[] {
  const fallback: ThemeInfo[] = [
    { id: "tokyo-night", label: "Tokyo Night", background: "#1a1b26", foreground: "#c0caf5", accent: "#7aa2f7" },
    { id: "catppuccin", label: "Catppuccin", background: "#1e1e2e", foreground: "#cdd6f4", accent: "#89b4fa" },
    { id: "gruvbox", label: "Gruvbox", background: "#282828", foreground: "#ebdbb2", accent: "#d79921" },
    { id: "nord", label: "Nord", background: "#2e3440", foreground: "#eceff4", accent: "#88c0d0" },
    { id: "rose-pine", label: "Rose Pine", background: "#191724", foreground: "#e0def4", accent: "#ebbcba" },
    { id: "everforest", label: "Everforest", background: "#2d353b", foreground: "#d3c6aa", accent: "#a7c080" },
    { id: "kanagawa", label: "Kanagawa", background: "#1f1f28", foreground: "#dcd7ba", accent: "#7e9cd8" },
  ];

  if (!existsSync(themesDir)) return fallback;

  try {
    const entries = readdirSync(themesDir, { withFileTypes: true })
      .filter(entry => entry.isDirectory() && isValidThemeName(entry.name))
      .map(entry => entry.name)
      .sort((a, b) => a.localeCompare(b));

    if (entries.length === 0) return fallback;

    return entries.map(id => {
      const dir = join(themesDir, id);
      let background: string | undefined;
      let foreground: string | undefined;
      let accent: string | undefined;

      for (const candidate of ["colors.toml", "alacritty.toml", "waybar.css", "hyprland.conf"]) {
        const file = join(dir, candidate);
        if (!existsSync(file)) continue;
        try {
          const text = readFileSync(file, "utf8");
          background ??= extractColor(text, [
            /background\s*=\s*["']?(#?[0-9a-f]{6})/i,
            /@define-color\s+background\s+(#[0-9a-f]{6})/i,
          ]);
          foreground ??= extractColor(text, [
            /foreground\s*=\s*["']?(#?[0-9a-f]{6})/i,
            /@define-color\s+foreground\s+(#[0-9a-f]{6})/i,
          ]);
          accent ??= extractColor(text, [
            /accent\s*=\s*["']?(#?[0-9a-f]{6})/i,
            /color4\s*=\s*["']?(#?[0-9a-f]{6})/i,
            /blue\s*=\s*["']?(#?[0-9a-f]{6})/i,
            /col\.active_border\s*=\s*rgb\(([0-9a-f]{6})\)/i,
          ]);
        } catch {
          // ignore unreadable theme metadata file
        }
      }

      return {
        id,
        label: formatThemeLabel(id),
        background,
        foreground,
        accent,
      };
    });
  } catch {
    return fallback;
  }
}

export class SessionSpawnerDaemon {
  private readonly sessions = new Map<string, ActiveProcess>();
  private readonly pendingOps = new Map<string, Promise<SessionStatus>>();
  private server: net.Server | null = null;
  private registry: UsersRegistry;

  constructor(private readonly options: SpawnerDaemonOptions) {
    this.registry = this.loadRegistry();
  }

  private loadRegistry(): UsersRegistry {
    try {
      if (existsSync(this.options.usersRegistryPath)) {
        const parsed = JSON.parse(readFileSync(this.options.usersRegistryPath, "utf8")) as UsersRegistry;
        if (parsed && parsed.version === 1 && parsed.users && typeof parsed.users === "object") {
          return parsed;
        }
      }
    } catch {
      // recreate clean registry on corrupt/missing file
    }
    return { version: 1, users: {} };
  }

  private saveRegistry(): void {
    const dir = dirname(this.options.usersRegistryPath);
    mkdirSync(dir, { recursive: true, mode: 0o755 });
    const tmp = `${this.options.usersRegistryPath}.tmp.${process.pid}`;
    writeFileSync(tmp, JSON.stringify(this.registry, null, 2) + "\n", { mode: 0o600 });
    renameSync(tmp, this.options.usersRegistryPath);
    try {
      chmodSync(this.options.usersRegistryPath, 0o600);
    } catch {
      // ignore
    }
  }

  private getOrAllocateUser(
    storageId: string,
    displayName: string,
    compositor?: CompositorChoice,
    theme?: string,
  ): UserSlotRecord {
    const now = new Date().toISOString();
    const existing = this.registry.users[storageId];
    if (existing) {
      existing.displayName = displayName.slice(0, 100) || existing.displayName;
      if (compositor) existing.compositor = compositor;
      if (theme) existing.theme = theme;
      existing.lastSeenAt = now;
      this.saveRegistry();
      return existing;
    }

    const usedSlots = new Set(Object.values(this.registry.users).map(u => u.slot));
    let slot = -1;
    for (let i = 0; i < this.options.maxUsers; i++) {
      if (!usedSlots.has(i)) {
        slot = i;
        break;
      }
    }
    if (slot === -1) {
      throw new SpawnerError(`Maximum desktop user capacity (${this.options.maxUsers}) reached.`, 429);
    }

    const username = `omabox${String(slot).padStart(3, "0")}`;
    const uid = this.options.baseUid + slot;
    const gid = this.options.baseUid + slot;
    const record: UserSlotRecord = {
      slot,
      uid,
      gid,
      username,
      home: join(this.options.usersRootDir, username),
      displayName: displayName.slice(0, 100) || username,
      compositor: compositor ?? this.options.defaultCompositor,
      theme: theme ?? this.options.defaultTheme,
      createdAt: now,
      lastSeenAt: now,
    };
    this.registry.users[storageId] = record;
    this.saveRegistry();
    return record;
  }

  private async ensureUserDirectories(record: UserSlotRecord): Promise<{ socketDir: string; runtimeDir: string }> {
    mkdirSync(this.options.usersRootDir, { recursive: true, mode: 0o711 });
    mkdirSync(this.options.socketsRootDir, { recursive: true, mode: 0o751 });
    mkdirSync(this.options.runtimeRootDir, { recursive: true, mode: 0o711 });

    const home = record.home;
    const firstInitMarker = join(home, ".kerndesk-initialized");
    const isNew = !existsSync(firstInitMarker);

    mkdirSync(home, { recursive: true, mode: 0o700 });
    if (isNew) {
      for (const skelDir of this.options.skelDirs) {
        if (!existsSync(skelDir)) continue;
        try {
          cpSync(skelDir, home, { recursive: true, force: true, preserveTimestamps: true });
        } catch {
          // continue if optional skel dir has unreadable entry
        }
      }
      for (const subdir of ["Desktop", "Documents", "Downloads", "Pictures", "Projects", ".config", ".local/share", ".cache"]) {
        mkdirSync(join(home, subdir), { recursive: true, mode: 0o700 });
      }
      writeFileSync(firstInitMarker, `initialized=${new Date().toISOString()}\n`, { mode: 0o600 });
    }

    const socketDir = join(this.options.socketsRootDir, record.username);
    const runtimeDir = join(this.options.runtimeRootDir, record.username);
    const runtimeTmp = join(runtimeDir, "tmp");

    mkdirSync(socketDir, { recursive: true, mode: 0o2750 });
    mkdirSync(runtimeDir, { recursive: true, mode: 0o700 });
    mkdirSync(runtimeTmp, { recursive: true, mode: 0o700 });

    if (this.options.useSetpriv) {
      // Recursively own newly initialized home, and always enforce strict directory ownership + modes.
      if (isNew) {
        await execFileAsync("chown", ["-R", `${record.uid}:${record.gid}`, home]);
      } else {
        chownSync(home, record.uid, record.gid);
      }
      chmodSync(home, 0o700);

      chownSync(runtimeDir, record.uid, record.gid);
      chmodSync(runtimeDir, 0o700);
      chownSync(runtimeTmp, record.uid, record.gid);
      chmodSync(runtimeTmp, 0o700);

      // Setgid cloudron on socketDir so Selkies' Unix socket inherits group `cloudron`
      // and is readable/connectable ONLY by this user and the `cloudron` gateway!
      chownSync(socketDir, record.uid, this.options.cloudronGid);
      chmodSync(socketDir, 0o2750);
    }

    return { socketDir, runtimeDir };
  }

  private buildUserSpawn(record: UserSlotRecord, bin: string, args: string[]): { cmd: string; args: string[] } {
    if (!this.options.useSetpriv) {
      return { cmd: bin, args };
    }
    return {
      cmd: "setpriv",
      args: [
        `--reuid=${record.uid}`,
        `--regid=${record.gid}`,
        "--clear-groups",
        "--no-new-privs",
        "--",
        bin,
        ...args,
      ],
    };
  }

  private buildUserEnv(
    record: UserSlotRecord,
    runtimeDir: string,
    extraEnv?: Record<string, string>,
    waylandOverride?: string,
  ): NodeJS.ProcessEnv {
    const basePath = "/usr/local/bin:/usr/share/omarchy/bin:/lsiopy/bin:/usr/bin:/bin";
    const pathParts = this.options.waylandToolEnvPath
      ? [this.options.waylandToolEnvPath, basePath]
      : [basePath];
    if (!this.options.useSetpriv && process.env.PATH) {
      pathParts.push(process.env.PATH);
    }

    const env: NodeJS.ProcessEnv = {
      PATH: pathParts.join(":"),
      HOME: record.home,
      USER: record.username,
      LOGNAME: record.username,
      SHELL: resolveShellBinary(),
      LANG: "en_US.UTF-8",
      LC_ALL: "en_US.UTF-8",
      XDG_RUNTIME_DIR: runtimeDir,
      TMPDIR: join(runtimeDir, "tmp"),
      XDG_CONFIG_HOME: join(record.home, ".config"),
      XDG_DATA_HOME: join(record.home, ".local/share"),
      XDG_CACHE_HOME: join(record.home, ".cache"),
      DBUS_SESSION_BUS_ADDRESS: `unix:path=${join(runtimeDir, "bus")}`,
      PULSE_RUNTIME_PATH: join(runtimeDir, "pulse"),
      PULSE_SERVER: `unix:${join(runtimeDir, "pulse/native")}`,
      WAYLAND_DISPLAY: waylandOverride ?? resolveAppWaylandDisplay(runtimeDir),
      XDG_SESSION_TYPE: "wayland",
    };

    if (extraEnv && typeof extraEnv === "object") {
      for (const [k, v] of Object.entries(extraEnv)) {
        if (typeof v !== "string") continue;
        if (!ENV_KEY_RE.test(k) || PROTECTED_ENV_KEYS.has(k)) continue;
        if (v.includes("\0")) continue;
        env[k] = v;
      }
    }
    return env;
  }

  private runConfinedFsHelper(
    record: UserSlotRecord,
    runtimeDir: string,
    helperArgs: string[],
    stdinBuf?: Buffer,
  ): Promise<{ stdout: Buffer; stderr: string; code: number }> {
    return new Promise((resolve, reject) => {
      const { cmd, args } = this.buildUserSpawn(record, process.execPath, ["-e", CONFINED_FS_HELPER_JS, ...helperArgs]);
      const child = spawn(cmd, args, {
        cwd: record.home,
        env: this.buildUserEnv(record, runtimeDir),
        stdio: [stdinBuf ? "pipe" : "ignore", "pipe", "pipe"],
      });

      const outChunks: Buffer[] = [];
      const errChunks: Buffer[] = [];
      let totalOut = 0;
      let killed = false;

      const timer = setTimeout(() => {
        killed = true;
        child.kill("SIGKILL");
        reject(new SpawnerError("Filesystem operation timed out.", 504));
      }, 30_000);

      child.stdout?.on("data", (chunk: Buffer) => {
        totalOut += chunk.length;
        if (totalOut > MAX_FILE_BYTES + 65_536) {
          killed = true;
          child.kill("SIGKILL");
          return;
        }
        outChunks.push(chunk);
      });
      child.stderr?.on("data", (chunk: Buffer) => {
        if (errChunks.length < 64) errChunks.push(chunk);
      });
      child.on("error", err => {
        clearTimeout(timer);
        reject(err);
      });
      child.on("close", code => {
        clearTimeout(timer);
        if (killed && totalOut > MAX_FILE_BYTES + 65_536) {
          reject(new SpawnerError(`File exceeds ${MAX_FILE_BYTES} byte limit.`, 413));
          return;
        }
        resolve({
          stdout: Buffer.concat(outChunks),
          stderr: Buffer.concat(errChunks).toString("utf8").trim(),
          code: code ?? 1,
        });
      });

      if (stdinBuf && child.stdin) {
        child.stdin.on("error", () => {});
        child.stdin.end(stdinBuf);
      }
    });
  }

  private mapFsHelperFailure(code: number, stderr: string): never {
    if (code === 40) throw new SpawnerError(stderr || "Invalid path.", 400);
    if (code === 43) throw new SpawnerError(stderr || "File exceeds maxBytes limit.", 413);
    if (code === 44) throw new SpawnerError(stderr || "File or directory not found.", 404);
    throw new SpawnerError(stderr || "Filesystem operation failed.", 500);
  }

  private async resolveConfinedCwd(
    record: UserSlotRecord,
    runtimeDir: string,
    workspace: string | undefined,
    requestedCwd: string | undefined,
  ): Promise<string> {
    const res = await this.runConfinedFsHelper(record, runtimeDir, [
      "ensureCwd",
      record.home,
      workspace ?? "",
      requestedCwd ?? "",
    ]);
    if (res.code !== 0) {
      this.mapFsHelperFailure(res.code, res.stderr);
    }
    return res.stdout.toString("utf8").trim() || record.home;
  }

  private buildStatus(storageId: string): SessionStatus {
    const active = this.sessions.get(storageId);
    const record = active?.record ?? this.registry.users[storageId];
    if (!active) {
      return {
        storageId,
        username: record?.username,
        state: "stopped",
        compositor: record?.compositor ?? this.options.defaultCompositor,
        theme: record?.theme ?? this.options.defaultTheme,
      };
    }

    // Read active compositor marker written by kerndesk-user-session.sh if present.
    let activeCompositor = active.activeCompositor;
    const compFile = join(active.runtimeDir, "active-compositor");
    try {
      if (existsSync(compFile)) {
        const val = readFileSync(compFile, "utf8").trim();
        if (val === "labwc" || val === "hyprland") {
          activeCompositor = val;
          active.activeCompositor = val;
        }
      }
    } catch {
      // ignore
    }

    return {
      storageId,
      username: active.record.username,
      state: active.state,
      compositor: active.compositor,
      activeCompositor,
      theme: active.theme,
      socketPath: active.state === "running" ? active.socketPath : undefined,
      startedAt: active.startedAt,
      error: active.error,
    };
  }

  private runSerialized(storageId: string, fn: () => Promise<SessionStatus>): Promise<SessionStatus> {
    const prev = this.pendingOps.get(storageId) ?? Promise.resolve(this.buildStatus(storageId));
    const next = prev.catch(() => this.buildStatus(storageId)).then(fn);
    this.pendingOps.set(storageId, next);
    return next.finally(() => {
      if (this.pendingOps.get(storageId) === next) {
        this.pendingOps.delete(storageId);
      }
    });
  }

  async startSession(
    storageId: string,
    displayName: string,
    compositor?: CompositorChoice,
    theme?: string,
  ): Promise<SessionStatus> {
    return this.runSerialized(storageId, async () => {
      const existing = this.sessions.get(storageId);
      if (existing && existing.state === "running" && existing.child.exitCode === null) {
        if (await probeUnixSocket(existing.socketPath)) {
          return this.buildStatus(storageId);
        }
        await this.terminateProcess(existing);
        this.sessions.delete(storageId);
      }

      const record = this.getOrAllocateUser(storageId, displayName, compositor, theme);
      const { socketDir, runtimeDir } = await this.ensureUserDirectories(record);
      const socketPath = join(socketDir, "selkies.sock");
      // The Selkies listener predates the desktop. A fresh marker avoids
      // reusing a stale socket or an old compositor's readiness after restart.
      const readyFile = join(runtimeDir, "ready-" + randomUUID());
      try {
        rmSync(socketPath, { force: true });
      } catch {
        // ignore
      }

      const env: NodeJS.ProcessEnv = {
        PATH: "/usr/share/omarchy/bin:/lsiopy/bin:/usr/local/bin:/usr/bin:/bin",
        HOME: record.home,
        USER: record.username,
        LOGNAME: record.username,
        SHELL: "/usr/bin/bash",
        LANG: "en_US.UTF-8",
        LC_ALL: "en_US.UTF-8",
        XDG_RUNTIME_DIR: runtimeDir,
        TMPDIR: join(runtimeDir, "tmp"),
        XDG_CONFIG_HOME: join(record.home, ".config"),
        XDG_DATA_HOME: join(record.home, ".local/share"),
        XDG_CACHE_HOME: join(record.home, ".cache"),
        KERNDESK_USER_DISPLAY_NAME: record.displayName,
        KERNDESK_COMPOSITOR: record.compositor,
        KERNDESK_THEME: record.theme,
        KERNDESK_FRAMERATE: String(this.options.framerate),
        KERNDESK_VIDEO_CRF: String(this.options.videoCrf),
        KERNDESK_READY_FILE: readyFile,
        SELKIES_UNIX_SOCKET: socketPath,
        SELKIES_SUBFOLDER: "/desktop/",
      };

      const cmd = this.options.useSetpriv ? "setpriv" : this.options.sessionScript;
      const args = this.options.useSetpriv
        ? [
            `--reuid=${record.uid}`,
            `--regid=${record.gid}`,
            "--clear-groups",
            "--no-new-privs",
            "--",
            this.options.sessionScript,
          ]
        : [];

      const child = spawn(cmd, args, {
        cwd: record.home,
        env,
        detached: true,
        stdio: ["ignore", "pipe", "pipe"],
      });

      const active: ActiveProcess = {
        record,
        child,
        socketPath,
        runtimeDir,
        compositor: record.compositor,
        theme: record.theme,
        state: "starting",
        startedAt: new Date().toISOString(),
        logLines: [],
      };
      this.sessions.set(storageId, active);

      const recordLog = (chunk: Buffer, isErr: boolean) => {
        const lines = chunk.toString("utf8").split(/\r?\n/).filter(Boolean);
        for (const line of lines) {
          active.logLines.push(line);
          if (active.logLines.length > 40) active.logLines.shift();
          if (isErr) console.error(`[kerndesk-session:${record.username}] ${line}`);
        }
      };
      child.stdout?.on("data", chunk => recordLog(chunk, false));
      child.stderr?.on("data", chunk => recordLog(chunk, true));

      child.on("exit", (code, signal) => {
        if (this.sessions.get(storageId) === active) {
          if (active.state === "running" || active.state === "starting") {
            active.state = "error";
            active.error = `Desktop session exited (${signal ?? `code ${code}`}).`;
            console.error(`[kerndesk-spawner] ${record.username} exited (${signal ?? `code ${code}`})`);
          }
          try {
            rmSync(socketPath, { force: true });
          } catch {
            // ignore
          }
        }
      });

      const deadline = Date.now() + this.options.startupTimeoutMs;
      while (Date.now() < deadline) {
        if (child.exitCode !== null || child.signalCode !== null || child.killed) {
          active.state = "error";
          const tail = active.logLines.slice(-6).join(" | ");
          active.error = tail || `Desktop session exited prematurely (${child.exitCode}).`;
          console.error(`[kerndesk-spawner] ${record.username} failed to start: ${active.error}`);
          return this.buildStatus(storageId);
        }
        if (existsSync(readyFile) && await probeUnixSocket(socketPath) && child.exitCode === null && !child.signalCode) {
          active.state = "running";
          active.error = undefined;
          return this.buildStatus(storageId);
        }
        await sleep(150);
      }

      await this.terminateProcess(active);
      active.state = "error";
      active.error = active.logLines.slice(-6).join(" | ") || "Timed out waiting for Selkies Wayland session.";
      console.error(`[kerndesk-spawner] ${record.username} timed out: ${active.error}`);
      return this.buildStatus(storageId);
    });
  }

  private async terminateProcess(active: ActiveProcess): Promise<void> {
    const pid = active.child.pid;
    if (pid && active.child.exitCode === null) {
      try {
        process.kill(-pid, "SIGTERM");
      } catch {
        try {
          active.child.kill("SIGTERM");
        } catch {
          // ignore
        }
      }
      const deadline = Date.now() + 4_000;
      while (Date.now() < deadline && active.child.exitCode === null) {
        await sleep(100);
      }
      if (active.child.exitCode === null) {
        try {
          process.kill(-pid, "SIGKILL");
        } catch {
          try {
            active.child.kill("SIGKILL");
          } catch {
            // ignore
          }
        }
      }
    }
    try {
      rmSync(active.socketPath, { force: true });
    } catch {
      // ignore
    }
  }

  async stopSession(storageId: string): Promise<SessionStatus> {
    return this.runSerialized(storageId, async () => {
      const active = this.sessions.get(storageId);
      if (active) {
        await this.terminateProcess(active);
        this.sessions.delete(storageId);
      }
      return this.buildStatus(storageId);
    });
  }

  async restartSession(
    storageId: string,
    displayName: string,
    compositor?: CompositorChoice,
    theme?: string,
  ): Promise<SessionStatus> {
    await this.stopSession(storageId);
    return this.startSession(storageId, displayName, compositor, theme);
  }

  async applyTheme(storageId: string, theme: string): Promise<SessionStatus> {
    return this.runSerialized(storageId, async () => {
      const record = this.registry.users[storageId];
      const active = this.sessions.get(storageId);
      if (active) {
        if (active.state === "running" && existsSync(this.options.applyThemeScript)) {
          const env: NodeJS.ProcessEnv = {
            PATH: "/usr/share/omarchy/bin:/usr/local/bin:/usr/bin:/bin",
            HOME: active.record.home,
            USER: active.record.username,
            XDG_RUNTIME_DIR: active.runtimeDir,
            XDG_CONFIG_HOME: join(active.record.home, ".config"),
            XDG_DATA_HOME: join(active.record.home, ".local/share"),
            WAYLAND_DISPLAY: resolveAppWaylandDisplay(active.runtimeDir),
            XDG_CURRENT_DESKTOP: this.buildStatus(storageId).activeCompositor === "hyprland" ? "Hyprland" : "labwc",
            DBUS_SESSION_BUS_ADDRESS: "unix:path=" + join(active.runtimeDir, "bus"),
          };
          try {
            if (this.options.useSetpriv) {
              await execFileAsync(
                "setpriv",
                [
                  `--reuid=${active.record.uid}`,
                  `--regid=${active.record.gid}`,
                  "--clear-groups",
                  "--no-new-privs",
                  "--",
                  this.options.applyThemeScript,
                  theme,
                ],
                { env, timeout: 15_000 },
              );
            } else {
              await execFileAsync(this.options.applyThemeScript, [theme], { env, timeout: 15_000 });
            }
          } catch (err) {
            console.error(`[spawner] Theme switch to ${theme} failed:`, err);
            throw new SpawnerError("Unable to apply this desktop theme.", 503);
          }
        }
        active.theme = theme;
      }
      if (record) {
        record.theme = theme;
        this.saveRegistry();
      }
      return this.buildStatus(storageId);
    });
  }

  async execUserCommand(
    storageId: string,
    displayName: string,
    opts: ExecOptions,
    onChunk?: (stream: "stdout" | "stderr", data: string) => void,
    abortSignal?: AbortSignal,
  ): Promise<ExecResult> {
    if (opts.workspace !== undefined && !isValidWorkspaceSlug(opts.workspace)) {
      throw new SpawnerError("Invalid workspace slug.", 400);
    }

    let execArgv: string[];
    if (Array.isArray(opts.argv) && opts.argv.length > 0) {
      if (opts.argv.length > 256 || opts.argv.some(a => typeof a !== "string" || a.includes("\0"))) {
        throw new SpawnerError("Invalid argv array.", 400);
      }
      execArgv = opts.argv;
    } else if (typeof opts.command === "string" && opts.command.trim()) {
      if (opts.command.includes("\0")) {
        throw new SpawnerError("Invalid command containing NUL byte.", 400);
      }
      const sh = resolveShellBinary();
      execArgv = sh.endsWith("bash") ? [sh, "-lc", opts.command] : [sh, "-c", opts.command];
    } else {
      throw new SpawnerError("Either command or non-empty argv is required.", 400);
    }

    if (opts.autoStart === true) {
      const st = await this.startSession(storageId, displayName);
      if (st.state !== "running") {
        throw new SpawnerError(st.error || "Failed to start desktop session.", 503);
      }
    }

    const record = this.getOrAllocateUser(storageId, displayName);
    const { runtimeDir } = await this.ensureUserDirectories(record);
    const cwd = await this.resolveConfinedCwd(record, runtimeDir, opts.workspace, opts.cwd);
    const timeoutMs = Math.min(300_000, Math.max(500, Math.round(opts.timeoutMs ?? 30_000)));
    const env = this.buildUserEnv(record, runtimeDir, opts.env);
    const { cmd, args } = this.buildUserSpawn(record, execArgv[0], execArgv.slice(1));

    return new Promise((resolve, reject) => {
      if (abortSignal?.aborted) {
        reject(new SpawnerError("Command aborted.", 499));
        return;
      }

      const child = spawn(cmd, args, {
        cwd,
        env,
        detached: true,
        stdio: ["ignore", "pipe", "pipe"],
      });

      const outBufs: Buffer[] = [];
      const errBufs: Buffer[] = [];
      let outLen = 0;
      let errLen = 0;
      let timedOut = false;

      const killTree = () => {
        const pid = child.pid;
        if (!pid || child.exitCode !== null) return;
        try {
          process.kill(-pid, "SIGTERM");
        } catch {
          try {
            child.kill("SIGTERM");
          } catch {
            // ignore
          }
        }
        const killTimer = setTimeout(() => {
          if (child.exitCode === null) {
            try {
              process.kill(-pid, "SIGKILL");
            } catch {
              try {
                child.kill("SIGKILL");
              } catch {
                // ignore
              }
            }
          }
        }, 1_500);
        killTimer.unref();
      };

      const timer = setTimeout(() => {
        timedOut = true;
        killTree();
      }, timeoutMs);

      const onAbort = () => {
        clearTimeout(timer);
        killTree();
      };
      abortSignal?.addEventListener("abort", onAbort, { once: true });

      child.stdout?.on("data", (chunk: Buffer) => {
        const text = chunk.toString("utf8");
        onChunk?.("stdout", text);
        if (outLen < MAX_BUFFERED_EXEC_OUTPUT_BYTES) {
          const slice = chunk.subarray(0, MAX_BUFFERED_EXEC_OUTPUT_BYTES - outLen);
          outBufs.push(slice);
          outLen += slice.length;
        }
      });

      child.stderr?.on("data", (chunk: Buffer) => {
        const text = chunk.toString("utf8");
        onChunk?.("stderr", text);
        if (errLen < MAX_BUFFERED_EXEC_OUTPUT_BYTES) {
          const slice = chunk.subarray(0, MAX_BUFFERED_EXEC_OUTPUT_BYTES - errLen);
          errBufs.push(slice);
          errLen += slice.length;
        }
      });

      child.on("error", err => {
        clearTimeout(timer);
        abortSignal?.removeEventListener("abort", onAbort);
        const msg = err.message || String(err);
        onChunk?.("stderr", `${msg}\n`);
        resolve({ stdout: "", stderr: msg, code: 127 });
      });

      child.on("close", code => {
        clearTimeout(timer);
        abortSignal?.removeEventListener("abort", onAbort);
        let stderr = Buffer.concat(errBufs).toString("utf8");
        if (timedOut) {
          const note = `${stderr && !stderr.endsWith("\n") ? "\n" : ""}command timed out after ${timeoutMs} ms\n`;
          onChunk?.("stderr", note);
          stderr += note;
        }
        resolve({
          stdout: Buffer.concat(outBufs).toString("utf8"),
          stderr,
          code: timedOut ? 124 : (code ?? 1),
        });
      });
    });
  }

  async listUserFiles(
    storageId: string,
    displayName: string,
    relPath = "",
    workspace?: string,
  ): Promise<DesktopFileEntry[]> {
    if (workspace !== undefined && !isValidWorkspaceSlug(workspace)) {
      throw new SpawnerError("Invalid workspace slug.", 400);
    }
    const record = this.getOrAllocateUser(storageId, displayName);
    const { runtimeDir } = await this.ensureUserDirectories(record);
    const res = await this.runConfinedFsHelper(record, runtimeDir, [
      "list",
      record.home,
      workspace ?? "",
      relPath,
    ]);
    if (res.code !== 0) {
      this.mapFsHelperFailure(res.code, res.stderr);
    }
    return JSON.parse(res.stdout.toString("utf8")) as DesktopFileEntry[];
  }

  async readUserFile(
    storageId: string,
    displayName: string,
    relPath: string,
    maxBytes?: number,
    workspace?: string,
  ): Promise<DesktopFileReadResult> {
    if (workspace !== undefined && !isValidWorkspaceSlug(workspace)) {
      throw new SpawnerError("Invalid workspace slug.", 400);
    }
    const effectiveLimit =
      maxBytes !== undefined
        ? Math.min(MAX_FILE_BYTES, Math.max(0, Math.floor(maxBytes)))
        : MAX_FILE_BYTES;
    const record = this.getOrAllocateUser(storageId, displayName);
    const { runtimeDir } = await this.ensureUserDirectories(record);
    const res = await this.runConfinedFsHelper(record, runtimeDir, [
      "read",
      record.home,
      workspace ?? "",
      relPath,
      String(effectiveLimit),
    ]);
    if (res.code !== 0) {
      this.mapFsHelperFailure(res.code, res.stderr);
    }
    const nl = res.stdout.indexOf(0x0a);
    if (nl === -1) {
      throw new SpawnerError("Malformed file read response.", 500);
    }
    const meta = JSON.parse(res.stdout.subarray(0, nl).toString("utf8")) as {
      path: string;
      size: number;
      executable: boolean;
    };
    const rawBytes = res.stdout.subarray(nl + 1);
    return {
      path: meta.path,
      size: rawBytes.length,
      executable: meta.executable,
      content: rawBytes.toString("base64"),
    };
  }

  async writeUserFile(
    storageId: string,
    displayName: string,
    relPath: string,
    base64Content: string,
    executable = false,
    workspace?: string,
  ): Promise<DesktopFileWriteResult> {
    if (workspace !== undefined && !isValidWorkspaceSlug(workspace)) {
      throw new SpawnerError("Invalid workspace slug.", 400);
    }
    if (typeof base64Content !== "string") {
      throw new SpawnerError("content must be a base64 string.", 400);
    }
    const cleanB64 = base64Content.trim();
    if (cleanB64.length > Math.ceil(MAX_FILE_BYTES / 3) * 4 + 64) {
      throw new SpawnerError(`File exceeds ${MAX_FILE_BYTES} byte limit.`, 413);
    }
    if (cleanB64.length > 0 && !/^[A-Za-z0-9+/]+={0,2}$/.test(cleanB64.replace(/\s+/g, ""))) {
      throw new SpawnerError("Invalid base64 file content.", 400);
    }
    const buf = Buffer.from(cleanB64, "base64");
    if (buf.length > MAX_FILE_BYTES) {
      throw new SpawnerError(`File exceeds ${MAX_FILE_BYTES} byte limit.`, 413);
    }
    const record = this.getOrAllocateUser(storageId, displayName);
    const { runtimeDir } = await this.ensureUserDirectories(record);
    const res = await this.runConfinedFsHelper(
      record,
      runtimeDir,
      ["write", record.home, workspace ?? "", relPath, executable ? "1" : "0"],
      buf,
    );
    if (res.code !== 0) {
      this.mapFsHelperFailure(res.code, res.stderr);
    }
    return JSON.parse(res.stdout.toString("utf8")) as DesktopFileWriteResult;
  }

  private runShortUserBinary(
    record: UserSlotRecord,
    runtimeDir: string,
    bin: string,
    args: string[],
    opts?: { timeoutMs?: number; stdin?: Buffer | string; waylandDisplay?: string },
  ): Promise<{ stdout: Buffer; stderr: string; code: number }> {
    const timeoutMs = opts?.timeoutMs ?? 10_000;
    const spawned = this.buildUserSpawn(record, bin, args);
    return new Promise(resolve => {
      const child = spawn(spawned.cmd, spawned.args, {
        cwd: record.home,
        env: this.buildUserEnv(record, runtimeDir, undefined, opts?.waylandDisplay),
        stdio: [opts?.stdin !== undefined ? "pipe" : "ignore", "pipe", "pipe"],
      });
      const outChunks: Buffer[] = [];
      const errChunks: Buffer[] = [];
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
      }, timeoutMs);

      child.stdout?.on("data", (c: Buffer) => outChunks.push(c));
      child.stderr?.on("data", (c: Buffer) => {
        if (errChunks.length < 32) errChunks.push(c);
      });
      child.on("error", err => {
        clearTimeout(timer);
        resolve({ stdout: Buffer.alloc(0), stderr: err.message, code: 127 });
      });
      child.on("close", code => {
        clearTimeout(timer);
        resolve({
          stdout: Buffer.concat(outChunks),
          stderr: Buffer.concat(errChunks).toString("utf8").trim(),
          code: code ?? 1,
        });
      });

      if (opts?.stdin !== undefined && child.stdin) {
        child.stdin.on("error", () => {});
        child.stdin.end(opts.stdin);
      }
    });
  }

  private spawnDetachedUserApp(
    record: UserSlotRecord,
    runtimeDir: string,
    bin: string,
    args: string[],
  ): void {
    const spawned = this.buildUserSpawn(record, bin, args);
    const child = spawn(spawned.cmd, spawned.args, {
      cwd: record.home,
      env: this.buildUserEnv(record, runtimeDir),
      detached: true,
      stdio: "ignore",
    });
    child.on("error", () => {});
    child.unref();
  }

  private async ensureRunningActive(
    storageId: string,
    displayName: string,
    autoStart: boolean,
  ): Promise<ActiveProcess> {
    let active = this.sessions.get(storageId);
    if (!active || active.state !== "running" || active.child.exitCode !== null) {
      if (!autoStart) {
        throw new SpawnerError("Desktop session is not running.", 409);
      }
      const st = await this.startSession(storageId, displayName);
      if (st.state !== "running") {
        throw new SpawnerError(st.error || "Failed to start desktop session.", 503);
      }
      active = this.sessions.get(storageId);
    }
    if (!active || active.state !== "running") {
      throw new SpawnerError("Desktop session is not running.", 409);
    }
    return active;
  }

  async captureScreenshot(
    storageId: string,
    displayName: string,
    autoStart = true,
  ): Promise<ScreenshotResult> {
    const active = await this.ensureRunningActive(storageId, displayName, autoStart);
    const cmd = this.options.screenshotCommand ?? ["grim", "-t", "png", "-"];
    const primaryDisplay = resolveAppWaylandDisplay(active.runtimeDir);

    let capture = await this.runShortUserBinary(
      active.record,
      active.runtimeDir,
      cmd[0],
      cmd.slice(1),
      { timeoutMs: 10_000, waylandDisplay: primaryDisplay },
    );

    if (capture.code !== 0 && primaryDisplay !== "wayland-1") {
      capture = await this.runShortUserBinary(
        active.record,
        active.runtimeDir,
        cmd[0],
        cmd.slice(1),
        { timeoutMs: 10_000, waylandDisplay: "wayland-1" },
      );
    }

    if (capture.code !== 0 || capture.stdout.length === 0) {
      throw new SpawnerError(capture.stderr || "Wayland screen capture (grim) failed.", 503);
    }

    const dims = parsePngDimensions(capture.stdout);
    if (!dims) {
      throw new SpawnerError("Screen capture did not produce a valid PNG image.", 500);
    }

    // Best-effort active window metadata from wlr-foreign-toplevel-management (labwc / Hyprland)
    let activeWindow: { id: string; title?: string } | undefined;
    const toplevel = await this.runShortUserBinary(
      active.record,
      active.runtimeDir,
      "wlrctl",
      ["toplevel", "list"],
      { timeoutMs: 1_500, waylandDisplay: primaryDisplay },
    );
    if (toplevel.code === 0) {
      const firstLine = toplevel.stdout.toString("utf8").split(/\r?\n/).find(l => l.trim().length > 0);
      if (firstLine) {
        const colon = firstLine.indexOf(":");
        if (colon > 0) {
          const appId = firstLine.slice(0, colon).trim();
          const title = firstLine.slice(colon + 1).trim();
          activeWindow = { id: appId, ...(title ? { title } : {}) };
        } else {
          activeWindow = { id: firstLine.trim() };
        }
      }
    }

    return {
      image: capture.stdout.toString("base64"),
      mimeType: "image/png",
      width: dims.width,
      height: dims.height,
      ...(activeWindow ? { activeWindow } : {}),
    };
  }

  private async warpPointer(active: ActiveProcess, x: number, y: number): Promise<void> {
    const px = Math.max(0, Math.round(x));
    const py = Math.max(0, Math.round(y));
    const status = this.buildStatus(active.record.username);
    if (active.activeCompositor === "hyprland" || status.activeCompositor === "hyprland") {
      const hypr = await this.runShortUserBinary(
        active.record,
        active.runtimeDir,
        "hyprctl",
        ["dispatch", "movecursor", String(px), String(py)],
        { timeoutMs: 2_500 },
      );
      if (hypr.code === 0) return;
    }
    const reset = await this.runShortUserBinary(
      active.record,
      active.runtimeDir,
      "wlrctl",
      ["pointer", "move", "-16384", "-16384"],
      { timeoutMs: 3_000 },
    );
    if (reset.code !== 0) {
      throw new SpawnerError(reset.stderr || "wlrctl pointer move failed.", 500);
    }
    if (px > 0 || py > 0) {
      const move = await this.runShortUserBinary(
        active.record,
        active.runtimeDir,
        "wlrctl",
        ["pointer", "move", String(px), String(py)],
        { timeoutMs: 3_000 },
      );
      if (move.code !== 0) {
        throw new SpawnerError(move.stderr || "wlrctl pointer move failed.", 500);
      }
    }
  }

  async runDesktopActions(
    storageId: string,
    displayName: string,
    opts: ActionsOptions,
  ): Promise<ActionsResult> {
    if (opts.workspace !== undefined && !isValidWorkspaceSlug(opts.workspace)) {
      throw new SpawnerError("Invalid workspace slug.", 400);
    }
    const validated = validateDesktopActions(opts.actions, Boolean(opts.observe));
    if (!validated.ok) {
      throw new SpawnerError(validated.error, 400);
    }
    const active = await this.ensureRunningActive(storageId, displayName, opts.autoStart !== false);
    const actions: DesktopAction[] = validated.actions;

    let pendingDownButton: "left" | "right" | "middle" | null = null;
    let completed = 0;

    for (const action of actions) {
      switch (action.kind) {
        case "wait": {
          await sleep(Math.min(5_000, Math.max(0, Math.round(action.ms))));
          break;
        }
        case "pointer": {
          const btn = action.button ?? "left";
          const kind = action.type ?? "click";
          await this.warpPointer(active, action.x, action.y);
          if (kind === "click") {
            pendingDownButton = null;
            const res = await this.runShortUserBinary(
              active.record,
              active.runtimeDir,
              "wlrctl",
              ["pointer", "click", btn],
              { timeoutMs: 3_000 },
            );
            if (res.code !== 0) throw new SpawnerError(res.stderr || "wlrctl pointer click failed.", 500);
          } else if (kind === "double_click") {
            pendingDownButton = null;
            for (let c = 0; c < 2; c++) {
              const res = await this.runShortUserBinary(
                active.record,
                active.runtimeDir,
                "wlrctl",
                ["pointer", "click", btn],
                { timeoutMs: 3_000 },
              );
              if (res.code !== 0) throw new SpawnerError(res.stderr || "wlrctl pointer click failed.", 500);
              if (c === 0) await sleep(40);
            }
          } else if (kind === "down") {
            pendingDownButton = btn;
          } else if (kind === "up") {
            if (pendingDownButton) {
              const clickBtn = pendingDownButton;
              pendingDownButton = null;
              const res = await this.runShortUserBinary(
                active.record,
                active.runtimeDir,
                "wlrctl",
                ["pointer", "click", clickBtn],
                { timeoutMs: 3_000 },
              );
              if (res.code !== 0) throw new SpawnerError(res.stderr || "wlrctl pointer release failed.", 500);
            }
          }
          break;
        }
        case "scroll": {
          if (action.x !== undefined && action.y !== undefined) {
            await this.warpPointer(active, action.x, action.y);
          }
          const ticks = Math.min(20, Math.max(1, Math.round(action.amount ?? 3)));
          const units = ticks * 15;
          const dy = action.direction === "down" ? units : action.direction === "up" ? -units : 0;
          const dx = action.direction === "right" ? units : action.direction === "left" ? -units : 0;
          const res = await this.runShortUserBinary(
            active.record,
            active.runtimeDir,
            "wlrctl",
            ["pointer", "scroll", String(dy), String(dx)],
            { timeoutMs: 3_000 },
          );
          if (res.code !== 0) throw new SpawnerError(res.stderr || "wlrctl pointer scroll failed.", 500);
          break;
        }
        case "key": {
          const wtypeArgs = buildWtypeKeyArgs(action.key, action.modifiers);
          const res = await this.runShortUserBinary(
            active.record,
            active.runtimeDir,
            "wtype",
            wtypeArgs,
            { timeoutMs: 5_000 },
          );
          if (res.code !== 0) throw new SpawnerError(res.stderr || "wtype key injection failed.", 500);
          break;
        }
        case "type": {
          if (action.text.length > 0) {
            const res = await this.runShortUserBinary(
              active.record,
              active.runtimeDir,
              "wtype",
              ["--", action.text],
              { timeoutMs: 10_000 },
            );
            if (res.code !== 0) throw new SpawnerError(res.stderr || "wtype text typing failed.", 500);
          }
          break;
        }
        case "clipboard": {
          // Copy into Wayland clipboard via stdin (never exposing text in argv for clipboard daemon)
          await this.runShortUserBinary(
            active.record,
            active.runtimeDir,
            "wl-copy",
            [],
            { timeoutMs: 3_000, stdin: Buffer.from(action.text, "utf8") },
          );
          // Rakazo's computer_act sends `{ kind: "clipboard", text }` for text typing; type unless paste === false.
          if (action.paste !== false && action.text.length > 0) {
            const res = await this.runShortUserBinary(
              active.record,
              active.runtimeDir,
              "wtype",
              ["--", action.text],
              { timeoutMs: 10_000 },
            );
            if (res.code !== 0) throw new SpawnerError(res.stderr || "wtype paste typing failed.", 500);
          }
          break;
        }
        case "open": {
          let target = action.path;
          if (!/^https?:\/\//i.test(target)) {
            const baseDir = await this.resolveConfinedCwd(
              active.record,
              active.runtimeDir,
              opts.workspace,
              ".",
            );
            const candidate = join(baseDir, target.replace(/^\/+/, ""));
            if (candidate !== baseDir && !candidate.startsWith(`${baseDir}/`)) {
              throw new SpawnerError("open path escapes confined workspace.", 400);
            }
            target = candidate;
          }
          this.spawnDetachedUserApp(active.record, active.runtimeDir, "xdg-open", [target]);
          break;
        }
        case "launch": {
          const resolved = resolveLaunchApplication(action.application);
          this.spawnDetachedUserApp(
            active.record,
            active.runtimeDir,
            resolved.bin,
            action.uri ? [action.uri] : [],
          );
          break;
        }
        case "focus": {
          const resolved = resolveLaunchApplication(action.application);
          const focusRes = await this.runShortUserBinary(
            active.record,
            active.runtimeDir,
            "wlrctl",
            ["toplevel", "focus", resolved.matchId],
            { timeoutMs: 2_500 },
          );
          if (focusRes.code !== 0 || action.uri) {
            this.spawnDetachedUserApp(
              active.record,
              active.runtimeDir,
              resolved.bin,
              action.uri ? [action.uri] : [],
            );
          }
          break;
        }
      }
      completed += 1;
    }

    const settleMs = Math.min(5_000, Math.max(0, Math.round(opts.settleMs ?? 0)));
    if (settleMs > 0) {
      await sleep(settleMs);
    }

    if (opts.observe === true) {
      const observation = await this.captureScreenshot(storageId, displayName, false);
      return { completed, observation };
    }
    return { completed };
  }

  async openPtySession(
    storageId: string,
    displayName: string,
    opts?: PtyOpenOptions,
  ): Promise<PtyOpenResult> {
    if (opts?.workspace !== undefined && !isValidWorkspaceSlug(opts.workspace)) {
      throw new SpawnerError("Invalid workspace slug.", 400);
    }
    const record = this.getOrAllocateUser(storageId, displayName);
    const { socketDir, runtimeDir } = await this.ensureUserDirectories(record);
    const cwd = await this.resolveConfinedCwd(record, runtimeDir, opts?.workspace, opts?.cwd);
    const cols = Math.min(500, Math.max(10, Math.round(opts?.cols ?? 120)));
    const rows = Math.min(300, Math.max(4, Math.round(opts?.rows ?? 36)));
    const ptySocketPath = join(socketDir, `pty-${randomUUID()}.sock`);
    const pythonBin = resolvePythonBinary(this.options.pythonBin);
    const spawned = this.buildUserSpawn(record, pythonBin, [
      "-I",
      "-c",
      PYTHON_PTY_HELPER,
      ptySocketPath,
      cwd,
      String(cols),
      String(rows),
    ]);

    return new Promise((resolve, reject) => {
      const child = spawn(spawned.cmd, spawned.args, {
        cwd,
        env: this.buildUserEnv(record, runtimeDir),
        detached: true,
        stdio: ["ignore", "pipe", "pipe"],
      });

      let settled = false;
      let errText = "";
      let outText = "";

      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          child.kill("SIGKILL");
          reject(new SpawnerError("Timed out starting user PTY session.", 504));
        }
      }, 5_000);

      child.stdout?.on("data", (chunk: Buffer) => {
        outText += chunk.toString("utf8");
        if (!settled && outText.includes("READY")) {
          settled = true;
          clearTimeout(timer);
          child.stdout?.destroy();
          child.stderr?.destroy();
          child.unref();
          resolve({ ptySocketPath });
        }
      });

      child.stderr?.on("data", (chunk: Buffer) => {
        if (errText.length < 2048) errText += chunk.toString("utf8");
      });

      child.on("error", err => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(new SpawnerError(`Failed to spawn PTY helper: ${err.message}`, 500));
        }
      });

      child.on("exit", code => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(new SpawnerError(errText.trim() || `PTY helper exited prematurely (${code}).`, 500));
        }
      });
    });
  }

  private async handleRequest(req: SpawnerRequest, socket?: net.Socket): Promise<SpawnerResponse> {
    switch (req.op) {
      case "ping":
        return { ok: true, pong: true };
      case "themes":
        return { ok: true, themes: scanOmarchyThemes(this.options.themesDir) };
      case "status":
        if (!isValidStorageId(req.storageId, this.options.allowLocal)) {
          return { ok: false, error: "Invalid storageId", code: 400 };
        }
        return { ok: true, status: this.buildStatus(req.storageId) };
      case "start":
        if (!isValidStorageId(req.storageId, this.options.allowLocal)) {
          return { ok: false, error: "Invalid storageId", code: 400 };
        }
        if (req.compositor !== undefined && !isValidCompositor(req.compositor)) {
          return { ok: false, error: "Invalid compositor", code: 400 };
        }
        if (req.theme !== undefined && !isValidThemeName(req.theme)) {
          return { ok: false, error: "Invalid theme name", code: 400 };
        }
        return {
          ok: true,
          status: await this.startSession(
            req.storageId,
            typeof req.displayName === "string" ? req.displayName : "User",
            req.compositor,
            req.theme,
          ),
        };
      case "restart":
        if (!isValidStorageId(req.storageId, this.options.allowLocal)) {
          return { ok: false, error: "Invalid storageId", code: 400 };
        }
        if (req.compositor !== undefined && !isValidCompositor(req.compositor)) {
          return { ok: false, error: "Invalid compositor", code: 400 };
        }
        if (req.theme !== undefined && !isValidThemeName(req.theme)) {
          return { ok: false, error: "Invalid theme name", code: 400 };
        }
        return {
          ok: true,
          status: await this.restartSession(
            req.storageId,
            typeof req.displayName === "string" ? req.displayName : "User",
            req.compositor,
            req.theme,
          ),
        };
      case "stop":
        if (!isValidStorageId(req.storageId, this.options.allowLocal)) {
          return { ok: false, error: "Invalid storageId", code: 400 };
        }
        return { ok: true, status: await this.stopSession(req.storageId) };
      case "setTheme":
        if (!isValidStorageId(req.storageId, this.options.allowLocal)) {
          return { ok: false, error: "Invalid storageId", code: 400 };
        }
        if (!isValidThemeName(req.theme)) {
          return { ok: false, error: "Invalid theme name", code: 400 };
        }
        return { ok: true, status: await this.applyTheme(req.storageId, req.theme) };
      case "exec": {
        if (!isValidStorageId(req.storageId, this.options.allowLocal)) {
          return { ok: false, error: "Invalid storageId", code: 400 };
        }
        const abort = new AbortController();
        const onSocketClose = () => abort.abort();
        socket?.once("close", onSocketClose);
        try {
          const execResult = await this.execUserCommand(
            req.storageId,
            typeof req.displayName === "string" ? req.displayName : "User",
            {
              argv: req.argv,
              command: req.command,
              cwd: req.cwd,
              env: req.env,
              timeoutMs: req.timeoutMs,
              autoStart: req.autoStart,
              workspace: req.workspace,
            },
            req.stream && socket
              ? (streamEvent, data) => {
                  if (!socket.destroyed) {
                    socket.write(JSON.stringify({ streamEvent, data }) + "\n");
                  }
                }
              : undefined,
            abort.signal,
          );
          return {
            ok: true,
            execResult: req.stream ? { stdout: "", stderr: "", code: execResult.code } : execResult,
          };
        } finally {
          socket?.removeListener("close", onSocketClose);
        }
      }
      case "filesList":
        if (!isValidStorageId(req.storageId, this.options.allowLocal)) {
          return { ok: false, error: "Invalid storageId", code: 400 };
        }
        return {
          ok: true,
          files: await this.listUserFiles(
            req.storageId,
            typeof req.displayName === "string" ? req.displayName : "User",
            req.path ?? "",
            req.workspace,
          ),
        };
      case "filesRead":
        if (!isValidStorageId(req.storageId, this.options.allowLocal)) {
          return { ok: false, error: "Invalid storageId", code: 400 };
        }
        if (typeof req.path !== "string" || !req.path.trim()) {
          return { ok: false, error: "File path is required", code: 400 };
        }
        return {
          ok: true,
          fileRead: await this.readUserFile(
            req.storageId,
            typeof req.displayName === "string" ? req.displayName : "User",
            req.path,
            req.maxBytes,
            req.workspace,
          ),
        };
      case "filesWrite":
        if (!isValidStorageId(req.storageId, this.options.allowLocal)) {
          return { ok: false, error: "Invalid storageId", code: 400 };
        }
        if (typeof req.path !== "string" || !req.path.trim()) {
          return { ok: false, error: "File path is required", code: 400 };
        }
        return {
          ok: true,
          fileWrite: await this.writeUserFile(
            req.storageId,
            typeof req.displayName === "string" ? req.displayName : "User",
            req.path,
            req.content,
            req.executable === true,
            req.workspace,
          ),
        };
      case "screenshot":
        if (!isValidStorageId(req.storageId, this.options.allowLocal)) {
          return { ok: false, error: "Invalid storageId", code: 400 };
        }
        return {
          ok: true,
          screenshot: await this.captureScreenshot(
            req.storageId,
            typeof req.displayName === "string" ? req.displayName : "User",
            req.autoStart !== false,
          ),
        };
      case "actions":
        if (!isValidStorageId(req.storageId, this.options.allowLocal)) {
          return { ok: false, error: "Invalid storageId", code: 400 };
        }
        return {
          ok: true,
          actionsResult: await this.runDesktopActions(
            req.storageId,
            typeof req.displayName === "string" ? req.displayName : "User",
            {
              actions: req.actions,
              observe: req.observe,
              settleMs: req.settleMs,
              autoStart: req.autoStart,
              workspace: req.workspace,
            },
          ),
        };
      case "ptyOpen":
        if (!isValidStorageId(req.storageId, this.options.allowLocal)) {
          return { ok: false, error: "Invalid storageId", code: 400 };
        }
        return {
          ok: true,
          pty: await this.openPtySession(
            req.storageId,
            typeof req.displayName === "string" ? req.displayName : "User",
            {
              cwd: req.cwd,
              workspace: req.workspace,
              cols: req.cols,
              rows: req.rows,
            },
          ),
        };
      default:
        return { ok: false, error: "Unknown operation", code: 400 };
    }
  }

  async listen(): Promise<void> {
    const dir = dirname(this.options.spawnerSocketPath);
    mkdirSync(dir, { recursive: true, mode: 0o755 });
    rmSync(this.options.spawnerSocketPath, { force: true });

    const server = net.createServer(socket => {
      const chunks: Buffer[] = [];
      let totalBytes = 0;
      let dispatched = false;

      socket.on("data", (chunk: Buffer) => {
        if (dispatched) return;
        totalBytes += chunk.length;
        if (totalBytes > MAX_SPAWNER_FRAME_BYTES) {
          dispatched = true;
          socket.end(JSON.stringify({ ok: false, error: "Request too large", code: 413 }) + "\n");
          return;
        }
        const nl = chunk.indexOf(0x0a);
        if (nl === -1) {
          chunks.push(chunk);
          return;
        }
        dispatched = true;
        chunks.push(chunk.subarray(0, nl));
        const raw = Buffer.concat(chunks).toString("utf8");
        chunks.length = 0;

        let parsed: SpawnerRequest;
        try {
          parsed = JSON.parse(raw) as SpawnerRequest;
        } catch {
          socket.end(JSON.stringify({ ok: false, error: "Invalid JSON", code: 400 }) + "\n");
          return;
        }
        void this.handleRequest(parsed, socket)
          .then(res => {
            if (!socket.destroyed) {
              socket.end(JSON.stringify(res) + "\n");
            }
          })
          .catch(err => {
            if (!socket.destroyed) {
              const code = err instanceof SpawnerError ? err.code : 500;
              const msg = err instanceof Error ? err.message : "Spawner internal error";
              socket.end(JSON.stringify({ ok: false, error: msg, code }) + "\n");
            }
          });
      });
    });

    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(this.options.spawnerSocketPath, () => resolve());
    });

    if (this.options.useSetpriv) {
      chownSync(this.options.spawnerSocketPath, 0, this.options.cloudronGid);
      chmodSync(this.options.spawnerSocketPath, 0o660);
    } else {
      chmodSync(this.options.spawnerSocketPath, 0o600);
    }
    this.server = server;
  }

  async close(): Promise<void> {
    if (this.server) {
      await new Promise<void>(resolve => this.server!.close(() => resolve()));
      this.server = null;
    }
    await Promise.all([...this.sessions.keys()].map(id => this.stopSession(id)));
    rmSync(this.options.spawnerSocketPath, { force: true });
  }
}

export function createDefaultSpawnerOptions(env: NodeJS.ProcessEnv = process.env): SpawnerDaemonOptions {
  const cfg = loadRuntimeConfig(env);
  const isRoot = typeof process.getuid === "function" && process.getuid() === 0;
  const dataDir = env.KERNDESK_DATA_DIR || "/app/data";
  const runDir = env.KERNDESK_RUN_DIR || "/run/kerndesk";
  return {
    spawnerSocketPath: env.KERNDESK_SPAWNER_SOCKET || join(runDir, "spawner.sock"),
    usersRegistryPath: join(dataDir, "users.json"),
    usersRootDir: join(dataDir, "users"),
    socketsRootDir: join(runDir, "sockets"),
    runtimeRootDir: join(runDir, "runtime"),
    sessionScript: env.KERNDESK_SESSION_SCRIPT || "/usr/local/bin/kerndesk-user-session.sh",
    applyThemeScript: env.KERNDESK_APPLY_THEME_SCRIPT || "/usr/local/bin/kerndesk-apply-theme.sh",
    themesDir: env.KERNDESK_THEMES_DIR || "/usr/share/omarchy/themes",
    skelDirs: ["/etc/skel", "/usr/share/kerndesk/skel"],
    allowLocal: env.KERNDESK_LOCAL === "1",
    maxUsers: cfg.maxUsers,
    baseUid: Number.parseInt(env.KERNDESK_BASE_UID || "2000", 10) || 2000,
    cloudronGid: lookupGroupId("cloudron", 999),
    useSetpriv: isRoot && env.KERNDESK_DISABLE_SETPRIV !== "1",
    defaultCompositor: cfg.compositorDefault,
    defaultTheme: cfg.defaultTheme,
    framerate: cfg.framerate,
    videoCrf: cfg.videoCrf,
    startupTimeoutMs: Number.parseInt(env.KERNDESK_STARTUP_TIMEOUT_MS || "25000", 10) || 25_000,
  };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const options = createDefaultSpawnerOptions();
  const daemon = new SessionSpawnerDaemon(options);
  await daemon.listen();
  console.log(`[kerndesk-spawner] Listening on ${options.spawnerSocketPath} (setpriv=${options.useSetpriv})`);

  const shutdown = async () => {
    await daemon.close();
    process.exit(0);
  };
  process.on("SIGTERM", () => void shutdown());
  process.on("SIGINT", () => void shutdown());
}
