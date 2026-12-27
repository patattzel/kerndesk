# Tokens and MCP

An agent connects to the same Linux account and desktop as the person who issued its token. For a private agent desktop, sign in with a dedicated Cloudron account before creating the token.

## Issue a token

1. Open **Session → API / MCP**. Give the token a recognisable name such as `release-review`.
2. Start with **read** and **30 days**, the defaults in the web form. Choose **exec** only for a client that needs to change the desktop.
3. Choose **Generate Token**. Save the secret in your client's secret store before you close the dialog. The value is shown once.
4. Revoke unused tokens in the same panel. If a token leaks, revoke it and replace it in the client.

::: warning Screen and file access
Even a read token can return screenshots and file contents. An exec token allows arbitrary commands as your Linux user. Avoid sharing a desktop that contains private material with an untrusted client.
:::

## Configure a client

Use the **Streamable HTTP** endpoint `https://desk.example.org/mcp`. KernDesk supports MCP protocol `2025-03-26`. Replace the host and use your client's supported secret mechanism. The placeholder below has no access.

```json
{
  "mcpServers": {
    "kerndesk": {
      "type": "http",
      "url": "https://desk.example.org/mcp",
      "headers": {
        "Authorization": "Bearer kdk_REPLACE_ME",
        "X-Kerndesk-Workspace": "review"
      }
    }
  }
}
```

Ask for the current desktop status first. A read token should list four tools. An exec or full token should list nine. The optional workspace header is explained in the [REST reference](./rest.md#workspaces).

## Tool permissions

| Tool | Minimum scope | Use |
| --- | --- | --- |
| `kerndesk_status` | read | Inspect the session |
| `kerndesk_screenshot` | read | Return a PNG and metadata |
| `kerndesk_list_files` | read | List files in a directory |
| `kerndesk_read_file` | read | Retrieve file contents |
| `kerndesk_start` | exec | Start the desktop |
| `kerndesk_stop` | exec | End the session and close windows |
| `kerndesk_actions` | exec | Send mouse and keyboard input |
| `kerndesk_exec` | exec | Run commands as the desktop user |
| `kerndesk_write_file` | exec | Write a file |

All nine tools are available with **exec**. **Full** also remains scoped to the issuing user. Only a signed-in browser session can issue additional tokens.

## Rakazo

In Rakazo's own `/app/data/config.env`, set the two values below and restart Rakazo. Keep this file private.

```dotenv
KERNDESK_URL=https://desk.example.org
KERNDESK_API_TOKEN=kdk_REPLACE_ME
```

For a first task, try [reading a sample draft](./recipes.md#have-an-agent-read-a-draft).
