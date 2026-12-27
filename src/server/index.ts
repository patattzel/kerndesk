import http from "node:http";
import { createApp } from "./app.js";

const host = process.env.HOST || (process.env.CLOUDRON === "1" ? "0.0.0.0" : "127.0.0.1");
const port = Number.parseInt(process.env.PORT || "3000", 10) || 3000;

const { app, handleUpgrade, stopReaper } = createApp();
const server = http.createServer(app);

server.on("upgrade", (req, socket, head) => {
  void handleUpgrade(req, socket, head);
});

server.listen(port, host, () => {
  console.log(`[kerndesk] Omarchy browser and Studio gateway listening on http://${host}:${port}`);
});

const shutdown = () => {
  stopReaper();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 3000).unref();
};

process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
