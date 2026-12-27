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

## Trim a video in Omacut

1. Open **Trim Video (Omacut)** from the Studio desktop menu, then choose **Open a video**.
2. Drag the two yellow handles along the timeline. The shaded regions are outside the selection. Here a five-second test pattern has been trimmed to 2.96 seconds.
3. Click the downward arrow on the right to export. Check the proposed filename and folder. Save the result as a separate file and open it in Omaview.

![Omacut with a 2.96-second selection between the yellow handles](/trim.jpg)

To reproduce the example, run these commands in Foot. The first command generates a silent five-second clip. The `-n` option keeps an existing file of the same name intact.

```sh
ffmpeg -v error -f lavfi -i testsrc2 -t 5 -g 12 -n /tmp/kd031clip.mp4
omacut /tmp/kd031clip.mp4
```

If you kept the suggested name in `/tmp`, check the exported duration after closing Omacut.

```sh
ffprobe -v error -show_entries format=duration /tmp/kd031clip_trimmed.mp4
```

Use a folder under Home for clips you want to keep. Temporary files disappear when the container is replaced.

## Preview a picture

Open a sample image already included in the app from Foot.

```sh
omaview /app/code/dist/web/logo.png
```

Press Tab to hide the controls and scroll to zoom. The same command accepts a path to an image in your home directory.
