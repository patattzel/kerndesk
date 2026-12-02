import { existsSync, readFileSync } from "node:fs";

export type CompositorChoice = "auto" | "labwc" | "hyprland";

export interface RuntimeConfig {
  compositorDefault: CompositorChoice;
  defaultTheme: string;
  idleTimeoutMinutes: number;
  framerate: number;
  videoCrf: number;
  maxUsers: number;
  omarchyVersion: string;
  omarchyChannel: string;
}

const VALID_COMPOSITORS = new Set<CompositorChoice>(["auto", "labwc", "hyprland"]);
const THEME_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/i;

/**
 * Safely parses KEY=VALUE lines from an optional config file without executing
 * shell code. Environment variables already set in process.env take precedence.
 */
export function parseEnvFile(content: string): Record<string, string> {
  const result: Record<string, string> = {};
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    if (!/^[A-Z0-9_]+$/.test(key)) continue;
    let value = line.slice(eq + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    result[key] = value;
  }
  return result;
}

function readOmarchyVersion(): string {
  for (const file of ["/usr/share/kerndesk/omarchy-version", "/usr/share/omarchy/version"]) {
    try {
      if (existsSync(file)) {
        const raw = readFileSync(file, "utf8").trim();
        if (raw) return raw;
      }
    } catch {
      // ignore
    }
  }
  return process.env.OMARCHY_VERSION || "4.6";
}

function clampInt(raw: string | undefined, fallback: number, min: number, max: number): number {
  if (raw === undefined || raw === "") return fallback;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.max(min, Math.min(max, parsed));
}

export function loadRuntimeConfig(
  env: NodeJS.ProcessEnv = process.env,
  configFile = env.KERNDESK_CONFIG_FILE || "/app/data/config.env",
): RuntimeConfig {
  let fileVars: Record<string, string> = {};
  try {
    if (configFile && existsSync(configFile)) {
      fileVars = parseEnvFile(readFileSync(configFile, "utf8"));
    }
  } catch {
    // ignore unreadable optional config file
  }

  const get = (key: string) => {
    const fromEnv = env[key];
    return fromEnv !== undefined && fromEnv !== "" ? fromEnv : fileVars[key];
  };

  const rawComp = (get("KERNDESK_COMPOSITOR") || "auto").toLowerCase() as CompositorChoice;
  const compositorDefault: CompositorChoice = VALID_COMPOSITORS.has(rawComp) ? rawComp : "auto";

  const rawTheme = get("KERNDESK_DEFAULT_THEME") || "tokyo-night";
  const defaultTheme = THEME_RE.test(rawTheme) ? rawTheme : "tokyo-night";

  return {
    compositorDefault,
    defaultTheme,
    idleTimeoutMinutes: clampInt(get("KERNDESK_IDLE_TIMEOUT_MINUTES"), 20, 0, 1440),
    framerate: clampInt(get("KERNDESK_FRAMERATE"), 60, 15, 120),
    videoCrf: clampInt(get("KERNDESK_VIDEO_CRF"), 22, 10, 40),
    maxUsers: clampInt(get("KERNDESK_MAX_USERS"), 256, 1, 256),
    omarchyVersion: readOmarchyVersion(),
    omarchyChannel: env.OMARCHY_CHANNEL || "rc",
  };
}
