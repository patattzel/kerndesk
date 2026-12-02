import { defineConfig } from "vite";
import { securityHeaders } from "./src/server/headers.js";

export default defineConfig({
  build: { outDir: "dist/web" },
  server: {
    headers: securityHeaders,
    proxy: {
      "/api": "http://127.0.0.1:3000",
      "/auth": "http://127.0.0.1:3000",
      "/desktop": {
        target: "http://127.0.0.1:3000",
        ws: true,
      },
    },
  },
});
