import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import WebSocket from "ws";

import { EncryptedDatabase } from "../src/db.js";
import { EgressLogger } from "../src/egress_log.js";
import { buildOAuthPkceRequest } from "../src/integrations/email_oauth.js";
import { interpretWithGemini, resetGeminiModelCache } from "../src/integrations/gemini.js";
import { interpretWithLocalLLM } from "../src/integrations/local_llm.js";
import { fetchTikTokAccountSummary } from "../src/integrations/tiktok_api.js";
import { loadPlugins } from "../src/plugins_loader.js";
import { CommandRouter } from "../src/router.js";
import { validateStructuredAction } from "../src/schema.js";
import { SecurityGuard } from "../src/security.js";
import { startBrainServer } from "../src/server.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, "..", "..");
const CONFIG = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, "config", "default.json"), "utf8"));

function makeTempDir(name) {
  const dir = path.join(ROOT_DIR, "data", `test_tmp_${name}_${Date.now()}`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

test("EncryptedDatabase uses SQLCipher encryption, logs tables, queries and purges", () => {
  const dir = makeTempDir("db");
  const dbPath = path.join(dir, "test.db");
  const db = new EncryptedDatabase(dbPath, "super-secret-key-32-chars-minimum");

  try {
    const rawHeader = fs.readFileSync(dbPath).subarray(0, 16).toString("utf8");
    assert.notEqual(rawHeader, "SQLite format 3\u0000");

    const cmdId = db.logHeardCommand({
      transcript: "que horas são",
      confidence: 0.91,
      speakerVerified: true,
      speakerScore: 0.88,
    });
    assert.ok(cmdId > 0);
    db.logExecutedAction({
      commandId: cmdId,
      actionName: "clock",
      riskLevel: "low",
      status: "ok",
      resultText: "14:00",
    });

    db.logHeardCommand({
      transcript: "intruso falando",
      confidence: 0.7,
      speakerVerified: false,
      speakerScore: 0.22,
    });

    const today = db.queryHistoryByDay(0, 10);
    assert.equal(today.length, 2);

    const exported = db.exportAll();
    assert.equal(exported.heardCommands.length, 2);
    assert.equal(exported.unrecognizedVoiceAttempts.length, 1);

    db.wipeAll();
    assert.equal(db.getRecentHistory(10).length, 0);
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("CommandRouter enforces voice gate, lockout, risk confirmations, and PIN+challenge", async () => {
  const dir = makeTempDir("router");
  const db = new EncryptedDatabase(path.join(dir, "r.db"), "router-secret-key-1234567890");
  const egress = new EgressLogger(path.join(dir, "egress.jsonl"));
  const registry = await loadPlugins(path.join(ROOT_DIR, "brain", "plugins"));
  const security = new SecurityGuard({ maxFailures: 2, lockoutSeconds: 30 });
  const cfg = structuredClone(CONFIG);
  cfg.security.challenge_phrase_for_high_risk = true;
  cfg.integrations.gemini.enabled = false;

  const router = new CommandRouter({
    config: cfg,
    rootDir: ROOT_DIR,
    db,
    security,
    pluginRegistry: registry,
    egressLogger: egress,
    dryRun: true,
  });

  try {
    const clockRes = await router.handleMessage({
      id: "1",
      type: "command",
      text: "que horas são",
      confidence: 0.9,
      speakerVerified: true,
      speakerScore: 0.82,
    });
    assert.equal(clockRes.status, "ok");

    const idRes = await router.handleMessage({
      id: "1a",
      type: "command",
      text: "ônix qual nosso github",
      confidence: 0.9,
      speakerVerified: true,
      speakerScore: 0.82,
    });
    assert.equal(idRes.status, "ok");
    assert.match(idRes.reply, /lopezwrl/);

    const calcRes = await router.handleMessage({
      id: "1c",
      type: "command",
      text: "quanto é um mais um",
      confidence: 0.9,
      speakerVerified: true,
      speakerScore: 0.82,
    });
    assert.equal(calcRes.status, "ok");
    assert.match(calcRes.reply, /2/);

    const browserRes = await router.handleMessage({
      id: "1d",
      type: "command",
      text: "abrir github",
      confidence: 0.9,
      speakerVerified: true,
      speakerScore: 0.82,
    });
    assert.equal(browserRes.status, "ok");
    assert.match(browserRes.reply, /github/);

    const summaryRes = await router.handleMessage({
      id: "1e",
      type: "command",
      text: "últimas atualizações de tudo que a gente fez",
      confidence: 0.9,
      speakerVerified: true,
      speakerScore: 0.82,
    });
    assert.equal(summaryRes.status, "ok");
    assert.match(summaryRes.reply, /Nas últimas atualizações/);

    const byeRes = await router.handleMessage({
      id: "1f",
      type: "command",
      text: "ônix por hoje é só",
      confidence: 0.9,
      speakerVerified: true,
      speakerScore: 0.82,
    });
    assert.equal(byeRes.status, "ok");
    assert.equal(byeRes.controlAction, "quit_app");

    const emailRes = await router.handleMessage({
      id: "1b",
      type: "command",
      text: "computador abre o e-mail",
      confidence: 0.9,
      speakerVerified: true,
      speakerScore: 0.82,
    });
    assert.equal(emailRes.status, "ok");

    const termReq = await router.handleMessage({
      id: "2",
      type: "command",
      text: "abril terminal",
      speakerVerified: true,
    });
    assert.equal(termReq.status, "needs_confirmation");
    const termConfirm = await router.handleMessage({
      id: "3",
      type: "confirm",
      requestId: termReq.requestId,
      confirmed: true,
    });
    assert.equal(termConfirm.status, "ok");

    const powerReq = await router.handleMessage({
      id: "4",
      type: "command",
      text: "desligar computador",
      speakerVerified: true,
    });
    assert.equal(powerReq.status, "needs_confirmation");
    const pinAsk = await router.handleMessage({
      id: "5",
      type: "confirm",
      requestId: powerReq.requestId,
      confirmed: true,
    });
    assert.equal(pinAsk.status, "needs_pin");
    assert.ok(pinAsk.challengePhrase.split(" ").length === 3);

    const powerDone = await router.handleMessage({
      id: "6",
      type: "pin_verify",
      requestId: pinAsk.requestId,
      confirmed: true,
      pinOk: true,
      challengeAnswer: pinAsk.challengePhrase,
    });
    assert.equal(powerDone.status, "ok");

    const f1 = await router.handleMessage({ id: "7", type: "command", text: "que horas são", speakerVerified: false });
    const f2 = await router.handleMessage({ id: "8", type: "command", text: "que horas são", speakerVerified: false });
    const f3 = await router.handleMessage({ id: "9", type: "command", text: "que horas são", speakerVerified: true });
    assert.equal(f1.status, "denied");
    assert.equal(f2.status, "denied");
    assert.equal(f3.status, "denied");
    assert.match(f3.reply, /Bloqueio temporário/);
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Gemini schema validation blocks non-allowlisted actions and logs egress", async () => {
  const dir = makeTempDir("gemini");
  const egress = new EgressLogger(path.join(dir, "egress.jsonl"));
  const registry = await loadPlugins(path.join(ROOT_DIR, "brain", "plugins"));

  try {
    const blocked = validateStructuredAction(
      { pluginName: "shell_exec", args: { cmd: "rm -rf /" }, reply: "ok" },
      registry
    );
    assert.equal(blocked.valid, false);

    const mockFetch = async () => ({
      ok: true,
      json: async () => ({
        candidates: [
          {
            content: {
              parts: [{ text: JSON.stringify({ pluginName: "clock", args: { mode: "time" }, reply: "Vendo hora" }) }],
            },
          },
        ],
      }),
    });
    const res = await interpretWithGemini({
      transcript: "me diga o horário atual por favor",
      config: CONFIG,
      pluginRegistry: registry,
      egressLogger: egress,
      apiKey: "fake-key",
      fetchFn: mockFetch,
    });
    assert.equal(res.status, "ok");
    assert.equal(res.action.pluginName, "clock");
    assert.equal(egress.readRecent(5).length, 1);

    const offlineRes = await interpretWithGemini({
      transcript: "oi",
      config: CONFIG,
      pluginRegistry: registry,
      egressLogger: egress,
      apiKey: "fake-key",
      fetchFn: async () => {
        throw new Error("ENOTFOUND");
      },
    });
    assert.equal(offlineRes.status, "offline");

    // Auto mode + 404/429 fallback to next available text model
    resetGeminiModelCache();
    let calls = 0;
    const fallbackFetch = async (url) => {
      calls += 1;
      if (url.endsWith("/models")) {
        return {
          ok: true,
          json: async () => ({
            models: [
              { name: "models/gemini-2.5-flash-preview-tts", supportedGenerationMethods: ["generateContent"] },
              { name: "models/gemma-3-4b-it", supportedGenerationMethods: ["generateContent"] },
            ],
          }),
        };
      }
      if (url.includes("gemini-flash-latest")) {
        return { ok: false, status: 404 };
      }
      if (url.includes("gemini-flash-lite-latest")) {
        return { ok: false, status: 429 };
      }
      return {
        ok: true,
        json: async () => ({
          candidates: [
            {
              content: {
                parts: [{ text: JSON.stringify({ pluginName: "answer", args: { text: "Tudo ótimo!" }, reply: "Tudo ótimo!" }) }],
              },
            },
          ],
        }),
      };
    };
    const fallbackRes = await interpretWithGemini({
      transcript: "tudo bem",
      config: CONFIG,
      pluginRegistry: registry,
      egressLogger: egress,
      apiKey: "fake-key",
      fetchFn: fallbackFetch,
    });
    assert.equal(fallbackRes.status, "ok");
    assert.equal(fallbackRes.action.pluginName, "answer");
    assert.equal(calls, 4);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("OAuth Email, Official TikTok API, and Optional Local LLM work safely", async () => {
  const dir = makeTempDir("integ");
  const egress = new EgressLogger(path.join(dir, "egress.jsonl"));
  const registry = await loadPlugins(path.join(ROOT_DIR, "brain", "plugins"));

  try {
    const pkce = buildOAuthPkceRequest({ provider: "gmail", clientId: "cid-123" });
    assert.match(pkce.url, /gmail\.readonly/);
    assert.doesNotMatch(pkce.url, /password/);

    const ttDenied = await fetchTikTokAccountSummary({
      accessToken: "tok",
      action: "scrape_dms",
      egressLogger: egress,
    });
    assert.equal(ttDenied.status, "denied");

    const ttOk = await fetchTikTokAccountSummary({
      accessToken: "tok",
      action: "profile",
      egressLogger: egress,
      fetchFn: async () => ({
        ok: true,
        json: async () => ({
          data: { user: { display_name: "MeuPerfil", follower_count: 100, video_count: 5, likes_count: 500 } },
        }),
      }),
    });
    assert.equal(ttOk.status, "ok");
    assert.match(ttOk.reply, /MeuPerfil/);

    const llmRes = await interpretWithLocalLLM({
      transcript: "teste",
      config: CONFIG,
      rootDir: ROOT_DIR,
      pluginRegistry: registry,
    });
    assert.equal(llmRes.status, "disabled");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("WebSocket server enforces X-Session-Token on 127.0.0.1 and executes command", async () => {
  const dir = makeTempDir("ws");
  const token = "valid-session-token-123456";
  const srv = await startBrainServer({
    rootDir: ROOT_DIR,
    sessionToken: token,
    dbKey: "ws-db-key-1234567890",
    dbPathOverride: path.join(dir, "ws.db"),
    egressPathOverride: path.join(dir, "ws_egress.jsonl"),
    portOverride: 0,
  });

  try {
    await assert.rejects(
      () =>
        new Promise((resolve, reject) => {
          const bad = new WebSocket(`ws://127.0.0.1:${srv.port}`, {
            headers: { "X-Session-Token": "wrong-token" },
          });
          bad.on("open", () => resolve(bad));
          bad.on("error", reject);
        })
    );

    const reply = await new Promise((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${srv.port}`, {
        headers: { "X-Session-Token": token },
      });
      ws.on("open", () => {
        ws.send(
          JSON.stringify({
            id: "ws-1",
            type: "command",
            text: "que horas são",
            confidence: 0.95,
            speakerVerified: true,
            speakerScore: 0.9,
          })
        );
      });
      ws.on("message", (data) => {
        ws.close();
        resolve(JSON.parse(data.toString("utf8")));
      });
      ws.on("error", reject);
    });
    assert.equal(reply.status, "ok");
    assert.match(reply.reply, /Agora são/);
  } finally {
    await srv.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
