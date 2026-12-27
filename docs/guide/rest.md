# REST and WebSockets

Use HTTPS and an `Authorization: Bearer …` header. The examples use Bash on your local computer. Supply the token at the hidden prompt. Do not put a token in a URL, shared shell script or screenshot.

## Check status

```bash
desk=https://desk.example.org
read -rs -p 'KernDesk token: ' token
echo
kd() {
  curl --fail-with-body --silent --show-error \
    -H "Authorization: Bearer $token" "$@"
}
kd "$desk/api/desktop/status"
```

## Endpoints

The table uses paths relative to `/api/desktop/`.

| Method and path | Scope | Result |
| --- | --- | --- |
| GET `status` | read | Session state and compositor |
| GET `themes` | read | Available theme names |
| GET `files?mode=list` | read | Directory entries |
| GET `files?mode=read&path=plan.md` | read | Base64 content and file metadata |
| POST `screenshot` | read | Base64 PNG, MIME type and dimensions |
| POST `start`, `restart` or `stop` | exec | Desktop lifecycle change |
| POST `theme` | exec | Apply a theme such as `{"theme":"catppuccin"}` |
| POST `exec` | exec | Command output and exit code |
| POST `files` | exec | Write `path` and base64 `content`, optional `executable` |
| POST `actions` | exec | Run up to 24 actions and optionally observe the result |
| WS `pty` | exec | Interactive shell over a secure WebSocket |

## Workspaces

The optional header `X-Kerndesk-Workspace: review` selects `~/Workspaces/review` for file operations and sets the working directory for commands and PTYs. Names use 1–64 ASCII letters, digits, dots, underscores or hyphens. The names `.` and `..` are reserved. The binary file limit is 16 MiB.

The file API confines paths to the selected root. The header is optional and selected by the client. It does **not** sandbox a shell or create a new user. Use separate Linux accounts through Cloudron for separate trust boundaries.

```bash
kd -H 'X-Kerndesk-Workspace: review' "$desk/api/desktop/files?mode=list"
```

## Run a command

With an exec token, use an argument array to avoid shell quoting. The following example prints the working directory in the review workspace.

```bash
kd -H 'X-Kerndesk-Workspace: review' \
   -H 'Content-Type: application/json' \
   -d '{"argv":["pwd"]}' "$desk/api/desktop/exec"
```

Expect `stdout`, `stderr` and `code`. For streaming, add `Accept: application/x-ndjson` and use `curl -N`. Read the `stdout` and `stderr` events until the `exit` event.

## Control a window

Inspect the latest screenshot and active window before clicking. Dimensions change when the browser resizes. For example, send the following JSON to `POST /api/desktop/actions` to scroll down in a document and request an updated image.

```json
{
  "actions": [{ "kind": "scroll", "direction": "down", "amount": 2 }],
  "observe": true,
  "settleMs": 250
}
```

## Interactive terminal

Connect to `wss://desk.example.org/api/desktop/pty?cols=120&rows=36` with a WebSocket client that supports the Authorization header. Pass a workspace header if needed. Send shell input as raw data. To resize, send `{"type":"resize","cols":100,"rows":32}`. Rakazo clients can request `framing=rakazo`.

When finished with the examples, clear the Bash variables and helper.

```bash
unset token desk
unset -f kd
```
