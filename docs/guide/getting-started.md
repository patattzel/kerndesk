# Install on Cloudron

You need an x86_64 server running Cloudron 10 or later and permission to install community apps. The [manifest](https://github.com/patattzel/kerndesk/blob/main/CloudronManifest.json) sets a 4 GiB memory limit for the app. Active users share that limit.

## Use the dashboard

1. Open **App Store** in the Cloudron dashboard and choose **Add custom app** or **Community app**.
2. Paste the version catalog URL below. Check that the publisher is `patattzel` and the app is **KernDesk**.
3. Choose a location such as `desk.example.org`. Limit access to the users or groups who need a desktop.
4. Install and wait until Cloudron reports **Running**. Open the app and sign in with Cloudron.

```text
https://raw.githubusercontent.com/patattzel/kerndesk/main/CloudronVersions.json
```

## Use the Cloudron CLI

If you already have the CLI connected to your server, you can install from the same catalog.

```sh
cloudron install --versions-url https://raw.githubusercontent.com/patattzel/kerndesk/main/CloudronVersions.json
```

## Check your first session

Choose [Omarchy in the browser](./browser.md) to use sudo, or select **Studio** for the checks below.

Leave **Preferred desktop** on **Auto**. On the desktop, click the terminal icon at the bottom and run the following commands.

```sh
whoami
echo "$XDG_SESSION_TYPE"
wlr-randr
```

Expect an account such as `omabox000`. Resize the browser and run `wlr-randr` again. The current mode should follow the available area. See [display troubleshooting](./faq.md#small-desktop) if it stays small.

Create a folder in Folio, close the tab and open the app again with the same account. Your folder persists even if the desktop has stopped. Save open documents before testing **Stop** or **Restart**.

Continue with [native apps](./apps.md) or [agent access](./api-and-mcp.md).
