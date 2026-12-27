# What is KernDesk?

KernDesk gives each authorised Cloudron user an Arch Linux desktop in a browser tab. Choose [Omarchy in the browser](./browser.md) for a personal Linux VM with sudo. In Studio, apps run on the server. The browser displays the Wayland session through Selkies and sends keyboard and pointer input back.

![Studio desktop with a Markdown checklist in Omawrite, the KernDesk logo in Omaview and the dock](/desktop.jpg)

## A tour in three stops

1. **Top edge.** The KernDesk toolbar shows the running desktop. Open **Session** to change themes, choose a preferred desktop, connect an agent or stop work. The smaller panel underneath belongs to Linux.
2. **Bottom edge.** Launch Foot, Folio, Chromium or Omawrite from the dock. Open windows appear alongside these four starters. Right-click empty space in Studio for more apps.
3. **Left edge.** Expand the Selkies controls for display settings and transfers. These settings affect how this browser interacts with the remote session.

## Who shares the screen?

Signing in again with the same Cloudron identity reconnects to that user's session. An agent with a token from that account can see the same files and screen within its permissions. Give an agent a separate account if it needs its own desktop.

## KernDesk or Kernbox?

| Need | Starting point |
| --- | --- |
| Persistent graphical workspace with native Arch packages | KernDesk |
| Screenshots and GUI automation on the desktop you see | [KernDesk MCP](./api-and-mcp.md) |
| Multiple machines with separate Linux kernels in WebAssembly, VM snapshots or templates | [Kernbox](https://patattzel.github.io/kernbox/) |

KernDesk users share the host kernel. Linux permissions separate their home directories and session sockets. See [architecture](../architecture.md) for the boundaries.

[Install KernDesk](./getting-started.md) or try a [first project](./recipes.md).
