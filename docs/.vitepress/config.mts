import { defineConfig } from "vitepress";
import { version } from "../../package.json";

const repo = "https://github.com/patattzel/kerndesk";
const guide = (text: string, slug: string) => ({ text, link: "/guide/" + slug });
export default defineConfig({
  title: "KernDesk",
  description: "Install a native Arch Linux desktop on Cloudron. Use Omarchy apps in your browser or connect an agent over MCP.",
  base: "/kerndesk/",
  cleanUrls: true,
  lastUpdated: true,
  head: [
    ["link", { rel: "icon", type: "image/png", href: "/kerndesk/logo.png" }],
    ["meta", { name: "theme-color", content: "#0284c7" }]
  ],
  themeConfig: {
    logo: "/logo.png",
    nav: [
      guide("Get started", "getting-started"), guide("Apps", "apps"),
      guide("Recipes", "recipes"), guide("API & MCP", "api-and-mcp"), guide("FAQ", "faq"),
      { text: "v" + version, items: [
        { text: "Release notes", link: repo + "/releases/tag/v" + version },
        { text: "Cloudron manifest", link: repo + "/blob/main/CloudronManifest.json" },
        { text: "Report a problem", link: repo + "/issues" }
      ] }
    ],
    sidebar: [
      { text: "Start here", items: [
        guide("What is KernDesk?", "what-is-kerndesk"),
        guide("Install on Cloudron", "getting-started"),
        guide("Recipes and examples", "recipes")
      ] },
      { text: "Use the desktop", items: [
        guide("Omarchy in the browser", "browser"), guide("Studio sessions", "desktop"), guide("Omarchy apps", "apps"),
        guide("Keyboard shortcuts", "shortcuts")
      ] },
      { text: "Connect an agent", items: [
        guide("Tokens and MCP", "api-and-mcp"), guide("REST and WebSockets", "rest")
      ] },
      { text: "Administration", items: [
        guide("Settings and updates", "configuration"),
        { text: "Architecture and isolation", link: "/architecture" },
        { text: "Compatibility", link: "/compatibility" },
        guide("FAQ and troubleshooting", "faq")
      ] }
    ],
    socialLinks: [{ icon: "github", link: repo }],
    search: { provider: "local" },
    editLink: { pattern: repo + "/edit/main/docs/:path", text: "Edit this page on GitHub" },
    footer: { message: "Released under the MIT License · Built with Omarchy and Selkies", copyright: "KernDesk Contributors" },
    outline: { level: [2, 3], label: "On this page" }
  }
});
