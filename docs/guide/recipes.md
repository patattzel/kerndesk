# Recipes and examples

## Write a project note

1. Open **Files** and create a folder named `Fieldnotes` under Home.
2. Choose **Markdown (Omawrite)** from the desktop menu. Type a heading and a short checklist.
3. Press Ctrl+Shift+S or use **Save As**. Save the file as `Fieldnotes/plan.md` under Home.
4. Open Foot and check the saved text.

```sh
cat "$HOME/Fieldnotes/plan.md"
```

Reopen the file from Folio the next time you sign in. The home directory belongs to your Cloudron identity.

## Have an agent read a draft

Use a separate Cloudron account for the agent if your normal desktop has private material. On the account you intend to share, run this in Foot to create a sample file without overwriting an existing one.

```sh
mkdir -p "$HOME/Workspaces/review"
( set -C
  printf '%s\n' '# Release review' '- Check the dock' '- Try the launcher' > "$HOME/Workspaces/review/plan.md"
)
```

[Connect an MCP client](./api-and-mcp.md) with a **read** token and the header `X-Kerndesk-Workspace: review`. Ask it to do the following.

> List the files in this workspace, read plan.md and suggest one more check. Leave the desktop and files unchanged.

Expect the client to call `kerndesk_list_files` and `kerndesk_read_file`. The workspace header organises file paths. The token can still access the account's screen and can be used without that header.

## Check a blurry or small desktop

Open **Terminal** and run `wlr-randr`. Compare the current mode with the streaming area. For example, a browser viewport of 1360 × 840 CSS pixels with the 40-pixel toolbar visible leaves 1360 × 800 for the desktop at normal scaling.

Make the window narrower and run the command again. If the mode stays fixed, check [manual sizing and HiDPI](./faq.md#small-desktop).

## Preview a picture

Open a sample image already included in the app from Foot.

```sh
omaview /app/code/dist/web/logo.png
```

Press Tab to hide the controls and scroll to zoom. The same command accepts a path to an image in your home directory.
