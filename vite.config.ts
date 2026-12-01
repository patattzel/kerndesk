import { defineConfig } from "vite";
import express from "express";
import { isolationHeaders } from "./src/server/headers.js";
import { mirror } from "./src/server/mirror.js";

export default defineConfig({
  build: { outDir: "dist/web" },
  optimizeDeps: { exclude: ["unkernel/web"] },
  server: { headers: isolationHeaders },
  plugins: [{
    name: "kerndesk-local-services",
    configureServer(server) {
      const app = express();
      app.get("/api/session", (_req, res) => res.json({ storageId: "local", name: "Local profile", sso: false }));
      app.get("/api/runtime", (_req, res) => res.json({ mode: "browser", storage: "local", wisp: false, omarchyAvailable: true }));
      app.use("/packages/debian", mirror);
      server.middlewares.use(app);
    },
  }],
});
