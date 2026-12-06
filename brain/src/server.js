import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { WebSocketServer } from "ws";

import { EncryptedDatabase } from "./db.js";
import { EgressLogger } from "./egress_log.js";
import { loadPlugins } from "./plugins_loader.js";
import { CommandRouter } from "./router.js";
import { SecurityGuard, timingSafeTokenEqual } from "./security.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_ROOT = path.resolve(__dirname, "..", "..");

export async function startBrainServer({
  rootDir = process.env.ASSISTENTE_ROOT_DIR || DEFAULT_ROOT,
  sessionToken = process.env.ASSISTENTE_SESSION_TOKEN,
  dbKey = process.env.ASSISTENTE_DB_KEY,
  dbPathOverride = process.env.ASSISTENTE_DB_PATH,
  egressPathOverride = process.env.ASSISTENTE_EGRESS_PATH,
  hostOverride,
  portOverride,
} = {}) {
  if (!sessionToken || sessionToken.length < 16) {
    throw new Error("ASSISTENTE_SESSION_TOKEN ausente ou inválido.");
  }

  const configPath = path.resolve(rootDir, "config", "default.json");
  const config = JSON.parse(fs.readFileSync(configPath, "utf8"));

  const host = hostOverride || config?.bridge?.host || "127.0.0.1";
  if (host !== "127.0.0.1" && host !== "localhost") {
    throw new Error(`Host inválido para WebSocket local: ${host}`);
  }
  const port = Number(portOverride ?? config?.bridge?.port ?? 8765);

  const dbPath = path.resolve(rootDir, dbPathOverride || config?.database?.path || "data/assistant.db");
  const db = new EncryptedDatabase(dbPath, dbKey);

  const retentionDays = Number(config?.privacy?.history_retention_days ?? 30);
  if (retentionDays > 0) {
    db.purgeOlderThan(retentionDays);
  }

  const egressPath = path.resolve(rootDir, egressPathOverride || config?.egress?.log_path || "data/egress_log.jsonl");
  const egressLogger = new EgressLogger(egressPath);

  const pluginsDir = path.resolve(rootDir, "brain", "plugins");
  const pluginRegistry = await loadPlugins(pluginsDir);

  const secCfg = config?.security || {};
  const security = new SecurityGuard({
    maxFailures: Number(secCfg.max_auth_failures ?? 5),
    lockoutSeconds: Number(secCfg.lockout_seconds ?? 60),
    allowlistedProjectDirs: Array.isArray(secCfg.allowlisted_project_dirs)
      ? secCfg.allowlisted_project_dirs
      : [],
  });

  const router = new CommandRouter({
    config,
    rootDir,
    db,
    security,
    pluginRegistry,
    egressLogger,
  });

  const httpServer = http.createServer((_req, res) => {
    res.writeHead(404);
    res.end();
  });

  const wss = new WebSocketServer({ noServer: true });

  httpServer.on("upgrade", (req, socket, head) => {
    const token = req.headers["x-session-token"];
    if (!timingSafeTokenEqual(token, sessionToken)) {
      socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n");
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      wss.emit("connection", ws, req);
    });
  });

  wss.on("connection", (ws) => {
    ws.on("message", async (raw) => {
      let msg;
      try {
        msg = JSON.parse(raw.toString("utf8"));
      } catch {
        ws.send(JSON.stringify({ status: "error", reply: "JSON inválido." }));
        return;
      }
      const response = await router.handleMessage(msg);
      ws.send(JSON.stringify(response));
    });
  });

  await new Promise((resolve) => {
    httpServer.listen(port, host, resolve);
  });

  const actualPort = httpServer.address().port;

  return {
    host,
    port: actualPort,
    db,
    router,
    pluginRegistry,
    async close() {
      for (const client of wss.clients) {
        client.close();
      }
      await new Promise((resolve) => wss.close(resolve));
      await new Promise((resolve) => httpServer.close(resolve));
      db.close();
    },
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const srv = await startBrainServer();
  process.on("SIGINT", async () => {
    await srv.close();
    process.exit(0);
  });
  process.on("SIGTERM", async () => {
    await srv.close();
    process.exit(0);
  });
}
