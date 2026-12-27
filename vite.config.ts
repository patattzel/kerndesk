import { defineConfig } from "vite";
import { securityHeaders } from "./src/server/headers.js";

export default defineConfig({
  optimizeDeps: { exclude: ["unkernel/web"] },
  build: { outDir: "dist/web", rollupOptions: { input: ["index.html", "omarchy.html"] } },
  server: {
    headers: { ...securityHeaders, "Cross-Origin-Embedder-Policy": "require-corp" },
    proxy: {
      "/api/vm": { target: "http://127.0.0.1:3000", ws: true },
      "/api": "http://127.0.0.1:3000",
      "/auth": "http://127.0.0.1:3000",
      "/desktop": {
        target: "http://127.0.0.1:3000",
        ws: true,
      },
    },
  },
});
