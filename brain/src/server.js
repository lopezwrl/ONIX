import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { WebSocketServer } from "ws";

import { EncryptedDatabase } from "./db.js";
import { EgressLogger } from "./egress_log.js";
import { MobilePwaServer } from "./integrations/mobile_pwa.js";
import { TelegramBotBridge } from "./integrations/telegram_bot.js";
import { loadPlugins } from "./plugins_loader.js";
import { CommandRouter } from "./router.js";
import { SecurityGuard, timingSafeTokenEqual } from "./security.js";
import { detectSystemProfile, syncEnvironmentToMemory } from "./system_profile.js";
import { WhatsAppCallMonitor } from "./whatsapp_call_monitor.js";

function makeRemotePinVerifier(storedHash = process.env.ASSISTENTE_PIN_HASH) {
  return (pin) => {
    if (!storedHash || !storedHash.includes("$")) return false;
    const [salt, expected] = storedHash.split("$", 2);
    const actual = crypto.pbkdf2Sync(String(pin || "").trim(), salt, 150000, 32, "sha256").toString("hex");
    return timingSafeTokenEqual(actual, expected);
  };
}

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
  const port = Number(portOverride ?? process.env.ASSISTENTE_BRIDGE_PORT ?? config?.bridge?.port ?? 8765);

  const dbPath = path.resolve(rootDir, dbPathOverride || config?.database?.path || "data/assistant.db");
  const db = new EncryptedDatabase(dbPath, dbKey);

  const retentionDays = Number(config?.privacy?.history_retention_days ?? 7);
  const maxHistoryRows = Number(config?.privacy?.history_max_rows ?? 500);
  if (retentionDays > 0 || maxHistoryRows > 0) {
    db.purgeOlderThan(retentionDays, maxHistoryRows);
  } else {
    db.compact();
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
    verifyRemotePin: makeRemotePinVerifier(),
    systemProfile: null,
  });

  const telegramBot = new TelegramBotBridge({ router, egressLogger });
  router.telegramBot = telegramBot;
  if (router.isIntegrationEnabled("telegram") && telegramBot.isConfigured) {
    telegramBot.start();
  }

  const callMonitorCfg = config?.integrations?.whatsapp_calls || {};
  const whatsappCallMonitor = new WhatsAppCallMonitor({
    pollIntervalMs: Number(callMonitorCfg.poll_interval_ms ?? 3000),
    onIncomingCall: (call) => {
      router.handleMessage({ id: `call-${Date.now()}`, type: "incoming_call", ...call }).catch(() => {});
    },
  });
  if (callMonitorCfg.enabled !== false && process.platform === "win32") {
    whatsappCallMonitor.start();
  }

  let mobilePwa = null;
  const pwaCfg = config?.integrations?.mobile_pwa || {};
  const pwaToken = process.env.MOBILE_PWA_TOKEN;
  if (pwaCfg.enabled && pwaToken) {
    mobilePwa = new MobilePwaServer({
      host: pwaCfg.host || "0.0.0.0",
      port: Number(pwaCfg.port ?? 8788),
      token: pwaToken,
      router,
    });
    try {
      const info = await mobilePwa.start();
      router.mobilePwaInfo = info;
    } catch (err) {
      console.error("[mobile_pwa] Falha ao iniciar painel celular:", err?.message || err);
      mobilePwa = null;
    }
  }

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

  await new Promise((resolve, reject) => {
    const onErr = (err) => {
      httpServer.off("listening", onOk);
      reject(err);
    };
    const onOk = () => {
      httpServer.off("error", onErr);
      resolve();
    };
    httpServer.once("error", onErr);
    httpServer.once("listening", onOk);
    httpServer.listen(port, host);
  });

  // Populate installed apps/browser/projects asynchronously and sync non-sensitive context to encrypted memory
  const profilePromise = detectSystemProfile()
    .then((prof) => {
      router.systemProfile = prof;
      syncEnvironmentToMemory(db, prof);
    })
    .catch(() => {});

  const actualPort = httpServer.address().port;

  return {
    host,
    port: actualPort,
    db,
    router,
    pluginRegistry,
    async close() {
      await profilePromise.catch(() => {});
      telegramBot.stop();
      whatsappCallMonitor.stop();
      if (mobilePwa) await mobilePwa.close();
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
