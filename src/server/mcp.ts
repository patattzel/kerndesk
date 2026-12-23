import type { Request, Response } from "express";
import type { AuthContext } from "./auth.js";
import type { CompositorChoice, RuntimeConfig } from "./config.js";
import type { ActivityTracker } from "./selkies-proxy.js";
import {
  isValidCompositor,
  isValidThemeName,
  isValidWorkspaceSlug,
  MAX_ACTIONS_PER_BATCH,
  MAX_FILE_BYTES,
  validateDesktopActions,
  type DesktopBackend,
} from "./spawner-protocol.js";
import { hasTokenScope, type TokenScope } from "./tokens.js";

export const MCP_PROTOCOL_VERSION = "2025-03-26";
const MAX_MCP_UTF8_READ_BYTES = 512 * 1024; // 512 KiB default for UTF-8 text reads

interface JsonRpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
}

type McpContentPart =
  | { type: "text"; text: string }
  | { type: "image"; data: string; mimeType: "image/png" };

interface McpToolDef {
  name: string;
  description: string;
  requiredScope: TokenScope;
  inputSchema: Record<string, unknown>;
}

const MCP_TOOLS: McpToolDef[] = [
  {
    name: "kerndesk_status",
    description: "Inspect the current state, compositor, theme, and active client count of your isolated Omarchy 4.6 Wayland desktop.",
    requiredScope: "read",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "kerndesk_start",
    description: "Start or wake your isolated Omarchy 4.6 Wayland desktop session.",
    requiredScope: "exec",
    inputSchema: {
      type: "object",
      properties: {
        compositor: {
          type: "string",
          enum: ["auto", "labwc", "hyprland"],
          description: "Optional Wayland compositor choice",
        },
        theme: {
          type: "string",
          description: "Optional Omarchy 4.6 theme ID (e.g. tokyo-night, catppuccin)",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "kerndesk_stop",
    description: "Stop your running Omarchy 4.6 desktop session to free RAM and CPU (all files in your home directory persist).",
    requiredScope: "exec",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "kerndesk_screenshot",
    description: "Capture a lossless PNG screenshot of your Wayland desktop via grim along with screen dimensions and active window metadata.",
    requiredScope: "read",
    inputSchema: {
      type: "object",
      properties: {
        autoStart: {
          type: "boolean",
          description: "Automatically start the desktop session if currently stopped (default true)",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "kerndesk_actions",
    description:
      "Execute a batch of Wayland GUI actions (pointer move/click, scroll, key chords via wtype, text typing, clipboard via wl-copy, open URL/file, launch/focus app, wait) and optionally return a post-action screenshot.",
    requiredScope: "exec",
    inputSchema: {
      type: "object",
      required: ["actions"],
      properties: {
        actions: {
          type: "array",
          maxItems: MAX_ACTIONS_PER_BATCH,
          description: "Ordered GUI actions to perform (1..24 items)",
          items: {
            type: "object",
            required: ["kind"],
            properties: {
              kind: {
                type: "string",
                enum: ["pointer", "scroll", "key", "type", "clipboard", "open", "launch", "focus", "wait"],
              },
              x: { type: "number" },
              y: { type: "number" },
              button: { type: "string", enum: ["left", "right", "middle"] },
              type: { type: "string", enum: ["move", "down", "up", "click", "double_click"] },
              direction: { type: "string", enum: ["up", "down", "left", "right"] },
              amount: { type: "number" },
              key: { type: "string" },
              modifiers: { type: "array", items: { type: "string" } },
              text: { type: "string" },
              paste: { type: "boolean" },
              path: { type: "string" },
              application: { type: "string" },
              uri: { type: "string" },
              ms: { type: "number" },
            },
          },
        },
        observe: {
          type: "boolean",
          description: "Capture and return a PNG screenshot after completing the actions (default false)",
        },
        settleMs: {
          type: "number",
          description: "Milliseconds to wait after actions before taking the screenshot (0..5000)",
        },
        autoStart: {
          type: "boolean",
          description: "Automatically start the desktop session if stopped (default true)",
        },
        workspace: {
          type: "string",
          description: "Optional isolated sub-workspace slug under ~/Workspaces/<slug>",
        },
      },
    },
  },
  {
    name: "kerndesk_exec",
    description: "Execute a shell command or argv array unprivileged inside your isolated Linux desktop user environment and return stdout, stderr, and exit code.",
    requiredScope: "exec",
    inputSchema: {
      type: "object",
      properties: {
        command: { type: "string", description: "Shell command executed via bash -lc" },
        argv: {
          type: "array",
          items: { type: "string" },
          description: "Direct executable + arguments array (alternative to command)",
        },
        cwd: { type: "string", description: "Working directory (relative to home or workspace root)" },
        env: {
          type: "object",
          additionalProperties: { type: "string" },
          description: "Extra environment variables",
        },
        timeoutMs: {
          type: "integer",
          description: "Command timeout in milliseconds (default 30000, max 300000)",
        },
        autoStart: {
          type: "boolean",
          description: "Ensure graphical Wayland session is running before executing (default false)",
        },
        workspace: {
          type: "string",
          description: "Optional isolated sub-workspace slug under ~/Workspaces/<slug>",
        },
      },
    },
  },
  {
    name: "kerndesk_list_files",
    description: "List files and directories inside your isolated home directory (or ~/Workspaces/<workspace> when scoped).",
    requiredScope: "read",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Relative directory path (default root)" },
        workspace: { type: "string", description: "Optional workspace slug under ~/Workspaces/<slug>" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "kerndesk_read_file",
    description: "Read a file from your isolated home directory (or ~/Workspaces/<workspace>).",
    requiredScope: "read",
    inputSchema: {
      type: "object",
      required: ["path"],
      properties: {
        path: { type: "string", description: "Relative file path" },
        encoding: {
          type: "string",
          enum: ["utf8", "base64"],
          description: "Return UTF-8 text (default, up to 512 KiB) or base64 binary (up to 16 MiB)",
        },
        maxBytes: { type: "integer", description: "Maximum bytes to read" },
        workspace: { type: "string", description: "Optional workspace slug under ~/Workspaces/<slug>" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "kerndesk_write_file",
    description: "Create or atomically overwrite a file inside your isolated home directory (or ~/Workspaces/<workspace>).",
    requiredScope: "exec",
    inputSchema: {
      type: "object",
      required: ["path", "content"],
      properties: {
        path: { type: "string", description: "Relative file path" },
        content: { type: "string", description: "UTF-8 text content (or base64 when encoding='base64')" },
        encoding: { type: "string", enum: ["utf8", "base64"], default: "utf8" },
        executable: { type: "boolean", description: "Set executable file mode 0700 (default false)" },
        workspace: { type: "string", description: "Optional workspace slug under ~/Workspaces/<slug>" },
      },
      additionalProperties: false,
    },
  },
];

export function setMcpCorsHeaders(res: Response): void {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "POST, GET, DELETE, OPTIONS");
  res.setHeader(
    "Access-Control-Allow-Headers",
    "Authorization, Content-Type, Accept, Mcp-Session-Id, MCP-Protocol-Version, X-Kerndesk-Workspace",
  );
  res.setHeader("Cache-Control", "no-store");
}

function hasAccess(ctx: AuthContext, required: TokenScope): boolean {
  if (ctx.authKind === "session") return true;
  return hasTokenScope(ctx.tokenScope, required);
}

function rpcResult(res: Response, id: string | number | null | undefined, result: unknown): void {
  res.json({ jsonrpc: "2.0", id: id ?? null, result });
}

function rpcError(res: Response, id: string | number | null | undefined, code: number, message: string): void {
  res.json({ jsonrpc: "2.0", id: id ?? null, error: { code, message } });
}

function resolveWorkspaceArg(req: Request, args: Record<string, unknown>): string | undefined {
  const fromArg = typeof args.workspace === "string" && args.workspace.trim() ? args.workspace.trim() : undefined;
  const rawHeader = req.headers["x-kerndesk-workspace"];
  const headerStr = Array.isArray(rawHeader) ? rawHeader[0] : rawHeader;
  const fromHeader = typeof headerStr === "string" && headerStr.trim() ? headerStr.trim() : undefined;
  const chosen = fromArg ?? fromHeader;
  if (chosen !== undefined && !isValidWorkspaceSlug(chosen)) {
    throw new Error("Invalid workspace slug (must match ^[a-zA-Z0-9._-]{1,64}$ and not be '.' or '..').");
  }
  return chosen;
}

export interface McpDeps {
  backend: DesktopBackend;
  activity: ActivityTracker;
  runtimeConfig: RuntimeConfig;
  appVersion: string;
}

export function createMcpPostHandler(deps: McpDeps) {
  return async (req: Request, res: Response, authCtx: AuthContext): Promise<void> => {
    setMcpCorsHeaders(res);

    const body = req.body as JsonRpcRequest | undefined;
    if (!body || typeof body !== "object" || body.jsonrpc !== "2.0" || typeof body.method !== "string") {
      rpcError(res, null, -32600, "Invalid JSON-RPC 2.0 request");
      return;
    }

    const { id, method, params = {} } = body;

    if (method === "notifications/initialized" || method.startsWith("notifications/")) {
      res.status(202).end();
      return;
    }

    if (method === "ping") {
      rpcResult(res, id, {});
      return;
    }

    if (method === "initialize") {
      rpcResult(res, id, {
        protocolVersion: MCP_PROTOCOL_VERSION,
        capabilities: {
          tools: { listChanged: false },
        },
        serverInfo: {
          name: "kerndesk",
          version: deps.appVersion,
        },
        instructions:
          "KernDesk provides an isolated native Arch Linux + Omarchy 4.6 Wayland desktop per user. Use kerndesk_status / kerndesk_start, kerndesk_screenshot and kerndesk_actions for visual GUI control, and kerndesk_exec / kerndesk_list_files / kerndesk_read_file / kerndesk_write_file for shell and workspace operations.",
      });
      return;
    }

    if (method === "tools/list") {
      const tools = MCP_TOOLS.filter(t => hasAccess(authCtx, t.requiredScope)).map(t => ({
        name: t.name,
        description: t.description,
        inputSchema: t.inputSchema,
      }));
      rpcResult(res, id, { tools });
      return;
    }

    if (method === "tools/call") {
      const toolName = typeof params.name === "string" ? params.name : "";
      const args = (
        params.arguments && typeof params.arguments === "object" ? params.arguments : {}
      ) as Record<string, unknown>;
      const def = MCP_TOOLS.find(t => t.name === toolName);
      if (!def) {
        rpcError(res, id, -32602, `Unknown tool: ${toolName}`);
        return;
      }
      if (!hasAccess(authCtx, def.requiredScope)) {
        rpcResult(res, id, {
          isError: true,
          content: [
            {
              type: "text",
              text: `Insufficient API token scope: '${toolName}' requires '${def.requiredScope}' scope.`,
            },
          ],
        });
        return;
      }

      try {
        const content = await executeMcpTool(toolName, args, req, authCtx, deps);
        rpcResult(res, id, { content });
      } catch (err) {
        rpcResult(res, id, {
          isError: true,
          content: [{ type: "text", text: err instanceof Error ? err.message : String(err) }],
        });
      }
      return;
    }

    rpcError(res, id, -32601, `Method not found: ${method}`);
  };
}

async function executeMcpTool(
  toolName: string,
  args: Record<string, unknown>,
  req: Request,
  authCtx: AuthContext,
  deps: McpDeps,
): Promise<McpContentPart[]> {
  const { backend, activity, runtimeConfig } = deps;
  const { storageId, name: displayName } = authCtx.session;
  activity.touch(storageId);

  if (toolName === "kerndesk_status") {
    const status = await backend.status(storageId);
    const act = activity.get(storageId);
    return [
      {
        type: "text",
        text: JSON.stringify(
          {
            state: status.state,
            username: status.username,
            compositor: status.compositor,
            activeCompositor: status.activeCompositor,
            theme: status.theme,
            startedAt: status.startedAt,
            activeClients: act.activeClients,
            lastActiveAt: act.lastActiveAt ? new Date(act.lastActiveAt).toISOString() : undefined,
            error: status.error,
            omarchyVersion: runtimeConfig.omarchyVersion,
          },
          null,
          2,
        ),
      },
    ];
  }

  if (toolName === "kerndesk_start") {
    let compositor: CompositorChoice | undefined;
    if (args.compositor !== undefined) {
      if (!isValidCompositor(args.compositor)) {
        throw new Error("Invalid compositor choice (must be auto, labwc, or hyprland).");
      }
      compositor = args.compositor;
    }
    let theme: string | undefined;
    if (args.theme !== undefined) {
      if (!isValidThemeName(args.theme)) {
        throw new Error("Invalid theme name.");
      }
      theme = args.theme;
    }
    const status = await backend.start(storageId, displayName, { compositor, theme });
    return [
      {
        type: "text",
        text: JSON.stringify(
          {
            state: status.state,
            username: status.username,
            compositor: status.compositor,
            activeCompositor: status.activeCompositor,
            theme: status.theme,
            startedAt: status.startedAt,
            error: status.error,
            omarchyVersion: runtimeConfig.omarchyVersion,
          },
          null,
          2,
        ),
      },
    ];
  }

  if (toolName === "kerndesk_stop") {
    const status = await backend.stop(storageId);
    activity.clear(storageId);
    return [
      {
        type: "text",
        text: JSON.stringify(
          {
            state: status.state,
            username: status.username,
            compositor: status.compositor,
            theme: status.theme,
          },
          null,
          2,
        ),
      },
    ];
  }

  if (toolName === "kerndesk_screenshot") {
    if (!backend.screenshot) {
      throw new Error("Screenshot backend is not supported.");
    }
    const shot = await backend.screenshot(storageId, displayName, {
      autoStart: args.autoStart !== false,
    });
    return [
      {
        type: "image",
        data: shot.image,
        mimeType: "image/png",
      },
      {
        type: "text",
        text: JSON.stringify({
          mimeType: shot.mimeType,
          width: shot.width,
          height: shot.height,
          ...(shot.activeWindow ? { activeWindow: shot.activeWindow } : {}),
        }),
      },
    ];
  }

  if (toolName === "kerndesk_actions") {
    if (!backend.actions) {
      throw new Error("GUI actions backend is not supported.");
    }
    const workspace = resolveWorkspaceArg(req, args);
    const observe = args.observe === true;
    const validated = validateDesktopActions(args.actions, observe);
    if (!validated.ok) {
      throw new Error(validated.error);
    }
    const settleMs =
      typeof args.settleMs === "number" && Number.isFinite(args.settleMs)
        ? Math.min(5000, Math.max(0, Math.round(args.settleMs)))
        : undefined;
    const result = await backend.actions(storageId, displayName, {
      actions: validated.actions,
      observe,
      settleMs,
      autoStart: args.autoStart !== false,
      workspace,
    });
    const parts: McpContentPart[] = [];
    if (result.observation) {
      parts.push({
        type: "image",
        data: result.observation.image,
        mimeType: "image/png",
      });
    }
    parts.push({
      type: "text",
      text: JSON.stringify({
        completed: result.completed,
        ...(result.observation
          ? {
              width: result.observation.width,
              height: result.observation.height,
              ...(result.observation.activeWindow
                ? { activeWindow: result.observation.activeWindow }
                : {}),
            }
          : {}),
      }),
    });
    return parts;
  }

  if (toolName === "kerndesk_exec") {
    if (!backend.exec) {
      throw new Error("Exec backend is not supported.");
    }
    const workspace = resolveWorkspaceArg(req, args);
    const command = typeof args.command === "string" ? args.command : undefined;
    const argv = Array.isArray(args.argv) ? (args.argv as string[]) : undefined;
    const cwd = typeof args.cwd === "string" ? args.cwd : undefined;
    const env =
      args.env && typeof args.env === "object" && !Array.isArray(args.env)
        ? (args.env as Record<string, string>)
        : undefined;
    const timeoutMs = typeof args.timeoutMs === "number" ? args.timeoutMs : undefined;
    const res = await backend.exec(storageId, displayName, {
      command,
      argv,
      cwd,
      env,
      timeoutMs,
      autoStart: args.autoStart === true,
      workspace,
    });
    return [{ type: "text", text: JSON.stringify(res, null, 2) }];
  }

  if (toolName === "kerndesk_list_files") {
    if (!backend.listFiles) {
      throw new Error("File listing backend is not supported.");
    }
    const workspace = resolveWorkspaceArg(req, args);
    const relPath = typeof args.path === "string" ? args.path : "";
    const files = await backend.listFiles(storageId, displayName, { path: relPath, workspace });
    return [{ type: "text", text: JSON.stringify({ path: relPath, files }, null, 2) }];
  }

  if (toolName === "kerndesk_read_file") {
    if (!backend.readFile) {
      throw new Error("File read backend is not supported.");
    }
    const workspace = resolveWorkspaceArg(req, args);
    const relPath = typeof args.path === "string" ? args.path : "";
    if (!relPath.trim()) throw new Error("path is required.");
    const encoding = args.encoding === "base64" ? "base64" : "utf8";
    const defaultCap = encoding === "base64" ? MAX_FILE_BYTES : MAX_MCP_UTF8_READ_BYTES;
    const maxBytes =
      typeof args.maxBytes === "number" && Number.isFinite(args.maxBytes) && args.maxBytes >= 0
        ? Math.min(MAX_FILE_BYTES, Math.floor(args.maxBytes))
        : defaultCap;
    const read = await backend.readFile(storageId, displayName, relPath, { maxBytes, workspace });
    if (encoding === "base64") {
      return [{ type: "text", text: JSON.stringify(read, null, 2) }];
    }
    return [{ type: "text", text: Buffer.from(read.content, "base64").toString("utf8") }];
  }

  if (toolName === "kerndesk_write_file") {
    if (!backend.writeFile) {
      throw new Error("File write backend is not supported.");
    }
    const workspace = resolveWorkspaceArg(req, args);
    const relPath = typeof args.path === "string" ? args.path : "";
    if (!relPath.trim()) throw new Error("path is required.");
    if (typeof args.content !== "string") throw new Error("content must be a string.");
    const encoding = args.encoding === "base64" ? "base64" : "utf8";
    const b64 =
      encoding === "base64"
        ? args.content
        : Buffer.from(args.content, "utf8").toString("base64");
    const written = await backend.writeFile(
      storageId,
      displayName,
      {
        path: relPath,
        content: b64,
        executable: args.executable === true,
      },
      { workspace },
    );
    return [{ type: "text", text: JSON.stringify(written, null, 2) }];
  }

  throw new Error(`Unhandled tool: ${toolName}`);
}
