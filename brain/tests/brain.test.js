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
import { buildCalendarOAuthUrl, createReminderTask, listTodayEvents } from "../src/integrations/google_calendar.js";
import { interpretWithLocalLLM } from "../src/integrations/local_llm.js";
import { MobilePwaServer } from "../src/integrations/mobile_pwa.js";
import { controlPairedPhone } from "../src/integrations/phone_link.js";
import { TelegramBotBridge } from "../src/integrations/telegram_bot.js";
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

    const nicolyRes = await router.handleMessage({
      id: "1a2",
      type: "command",
      text: "ônix quem é nicole",
      confidence: 0.9,
      speakerVerified: true,
      speakerScore: 0.82,
    });
    assert.equal(nicolyRes.status, "ok");
    assert.equal(nicolyRes.reply, "Nicoly é quem manda em todos nós.");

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

    // Phonetic PT-BR STT correction ("abrir de meio" / "abre de maio" -> gmail)
    const gmailPhoneticRes = await router.handleMessage({
      id: "1d2",
      type: "command",
      text: "ônix abrir de maio",
      confidence: 0.85,
      speakerVerified: true,
      speakerScore: 0.82,
    });
    assert.equal(gmailPhoneticRes.status, "ok");
    assert.match(gmailPhoneticRes.reply, /mail\.google\.com|gmail/i);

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

    // Continuous Modo Atento + descansar
    const attOn = await router.handleMessage({
      id: "1g",
      type: "command",
      text: "ônix fique atento",
      speakerVerified: true,
    });
    assert.equal(attOn.controlAction, "continuous_on");
    const attOff = await router.handleMessage({
      id: "1h",
      type: "command",
      text: "descansar",
      speakerVerified: true,
    });
    assert.equal(attOff.controlAction, "continuous_off");

    // System RAM status & YouTube Music
    const ramRes = await router.handleMessage({
      id: "1i",
      type: "command",
      text: "quanto de memória eu tenho",
      speakerVerified: true,
    });
    assert.equal(ramRes.status, "ok");
    assert.match(ramRes.reply, /RAM/);

    const ytmRes = await router.handleMessage({
      id: "1j",
      type: "command",
      text: "abrir youtube music",
      speakerVerified: true,
    });
    assert.equal(ytmRes.status, "ok");
    assert.match(ytmRes.reply, /music\.youtube\.com/);

    const ytmSongRes = await router.handleMessage({
      id: "1j2",
      type: "command",
      text: "tocar linkin park no youtube music",
      speakerVerified: true,
    });
    assert.equal(ytmSongRes.status, "ok");
    assert.match(ytmSongRes.reply, /music\.youtube\.com\/search\?q=linkin%20park/);

    // Installed app lookup from systemProfile
    router.systemProfile = {
      installedApps: { teamviewer: "C:\\Program Files\\TeamViewer\\TeamViewer.exe" },
    };
    const tvRes = await router.handleMessage({
      id: "1k",
      type: "command",
      text: "abre o teamviewer",
      speakerVerified: true,
    });
    assert.equal(tvRes.status, "ok");
    assert.match(tvRes.reply, /teamviewer/i);

    // Whisper punctuation + 'Abra o WhatsApp.' + 'Entre no GitHub.' + 'Mande uma mensagem no WhatsApp'
    router.systemProfile.installedApps.whatsapp = "shell:AppsFolder\\WhatsApp!App";
    const waRes = await router.handleMessage({
      id: "1l",
      type: "command",
      text: "Abra o WhatsApp.",
      speakerVerified: true,
    });
    assert.equal(waRes.status, "ok");
    assert.match(waRes.reply, /whatsapp/i);

    const ghRes = await router.handleMessage({
      id: "1m",
      type: "command",
      text: "Entre no GitHub.",
      speakerVerified: true,
    });
    assert.equal(ghRes.status, "ok");
    assert.match(ghRes.reply, /github\.com/i);

    const waMsgReq = await router.handleMessage({
      id: "1n",
      type: "command",
      text: "Mande uma mensagem no WhatsApp dizendo tudo bem.",
      speakerVerified: true,
    });
    assert.equal(waMsgReq.status, "needs_confirmation");

    // Multi-action Gemini schema validation
    const multiValid = validateStructuredAction(
      {
        actions: [
          { pluginName: "clock", args: { mode: "time" }, reply: "Vendo hora" },
          { pluginName: "open_browser", args: { site: "github" }, reply: "Abrindo GitHub" },
        ],
        reply: "Hora e GitHub abertos.",
      },
      registry
    );
    assert.equal(multiValid.valid, true);
    assert.equal(multiValid.isMulti, true);

    // Notes, Timer, and Weather plugins
    const noteAdd = await router.handleMessage({
      id: "1o",
      type: "command",
      text: "anotar que comprar café amanhã",
      speakerVerified: true,
    });
    assert.equal(noteAdd.status, "ok");
    const noteList = await router.handleMessage({
      id: "1p",
      type: "command",
      text: "o que eu anotei",
      speakerVerified: true,
    });
    assert.equal(noteList.status, "ok");
    assert.match(noteList.reply, /comprar café/);

    const timerStart = await router.handleMessage({
      id: "1q",
      type: "command",
      text: "marcar timer de 1 segundo",
      speakerVerified: true,
    });
    assert.equal(timerStart.status, "ok");
    await new Promise((r) => setTimeout(r, 1100));
    const polled = await router.handleMessage({ id: "1r", type: "poll_notifications" });
    assert.equal(polled.notifications.length, 1);
    assert.match(polled.notifications[0], /timer de 1 segundo/);

    router.fetchFn = async (url) => {
      if (url.includes("geocoding-api")) {
        return { ok: true, json: async () => ({ results: [{ name: "São Paulo", latitude: -23.5, longitude: -46.6 }] }) };
      }
      return { ok: true, json: async () => ({ current: { temperature_2m: 25, weather_code: 0 } }) };
    };
    const wxRes = await router.handleMessage({
      id: "1s",
      type: "command",
      text: "como está o tempo em São Paulo",
      speakerVerified: true,
    });
    assert.equal(wxRes.status, "ok");
    assert.match(wxRes.reply, /25 graus/);

    // Age, capabilities list, and conversation memory
    const ageRes = await router.handleMessage({
      id: "1t",
      type: "command",
      text: "quantos anos você tem",
      speakerVerified: true,
    });
    assert.equal(ageRes.status, "ok");
    assert.match(ageRes.reply, /2026|criado/i);

    const capRes = await router.handleMessage({
      id: "1u",
      type: "command",
      text: "o que você pode fazer",
      speakerVerified: true,
    });
    assert.equal(capRes.status, "ok");
    assert.match(capRes.reply, /WhatsApp/);
    assert.ok(router.conversationHistory.length >= 2);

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

    // PC window controls, sleep, health, temp cleanup, and recycle bin
    const closeTabRes = await router.handleMessage({
      id: "pc1",
      type: "command",
      text: "fechar aba",
      speakerVerified: true,
    });
    assert.equal(closeTabRes.status, "ok");

    const closeAllRes = await router.handleMessage({
      id: "pc2",
      type: "command",
      text: "fechar todas as abas",
      speakerVerified: true,
    });
    assert.equal(closeAllRes.status, "ok");

    const sleepReq = await router.handleMessage({
      id: "pc3",
      type: "command",
      text: "colocar computador para descansar",
      speakerVerified: true,
    });
    assert.equal(sleepReq.status, "needs_confirmation");
    const sleepConfirm = await router.handleMessage({
      id: "pc4",
      type: "confirm",
      requestId: sleepReq.requestId,
      confirmed: true,
    });
    assert.equal(sleepConfirm.status, "needs_pin");
    const sleepPin = await router.handleMessage({
      id: "pc5",
      type: "pin_verify",
      requestId: sleepConfirm.requestId,
      confirmed: true,
      pinOk: true,
      challengeAnswer: sleepConfirm.challengePhrase,
    });
    assert.equal(sleepPin.status, "ok");

    const healthRes = await router.handleMessage({
      id: "pc6",
      type: "command",
      text: "saúde do computador",
      speakerVerified: true,
    });
    assert.equal(healthRes.status, "ok");

    const cleanReq = await router.handleMessage({
      id: "pc7",
      type: "command",
      text: "limpar computador",
      speakerVerified: true,
    });
    assert.equal(cleanReq.status, "needs_confirmation");
    const cleanConfirm = await router.handleMessage({
      id: "pc8",
      type: "confirm",
      requestId: cleanReq.requestId,
      confirmed: true,
    });
    assert.equal(cleanConfirm.status, "ok");

    const binReq = await router.handleMessage({
      id: "pc9",
      type: "command",
      text: "limpar a lixeira",
      speakerVerified: true,
    });
    assert.equal(binReq.status, "needs_confirmation");
    const binConfirm = await router.handleMessage({
      id: "pc10",
      type: "confirm",
      requestId: binReq.requestId,
      confirmed: true,
    });
    assert.equal(binConfirm.status, "needs_pin");
    const binPin = await router.handleMessage({
      id: "pc11",
      type: "pin_verify",
      requestId: binConfirm.requestId,
      confirmed: true,
      pinOk: true,
      challengeAnswer: binConfirm.challengePhrase,
    });
    assert.equal(binPin.status, "ok");

    const closeOtherRes = await router.handleMessage({
      id: "pc12",
      type: "command",
      text: "fechar tudo",
      speakerVerified: true,
    });
    assert.equal(closeOtherRes.status, "ok");

    const wsSummaryRes = await router.handleMessage({
      id: "ws1",
      type: "command",
      text: "o que eu estava mexendo",
      speakerVerified: true,
    });
    assert.equal(wsSummaryRes.status, "ok");

    const wsRestoreRes = await router.handleMessage({
      id: "ws2",
      type: "command",
      text: "abrir abas anteriores",
      speakerVerified: true,
    });
    assert.equal(wsRestoreRes.status, "ok");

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

test("Smartphone integrations: Telegram bot, Mobile PWA, Phone Link, and Google Calendar", async () => {
  const dir = makeTempDir("mobile");
  const db = new EncryptedDatabase(path.join(dir, "m.db"), "mobile-secret-key-1234567890");
  const egress = new EgressLogger(path.join(dir, "egress.jsonl"));
  const registry = await loadPlugins(path.join(ROOT_DIR, "brain", "plugins"));
  const security = new SecurityGuard({ maxFailures: 3, lockoutSeconds: 30 });
  const cfg = structuredClone(CONFIG);
  cfg.integrations.gemini.enabled = false;

  const router = new CommandRouter({
    config: cfg,
    rootDir: ROOT_DIR,
    db,
    security,
    pluginRegistry: registry,
    egressLogger: egress,
    dryRun: true,
    verifyRemotePin: (pin) => pin === "4829",
  });

  const pwa = new MobilePwaServer({
    host: "127.0.0.1",
    port: 0,
    token: "mobile-pair-token-12345",
    router,
  });

  try {
    // 1. Telegram bot allowlist + high-risk confirm + PIN
    const sentMessages = [];
    const tg = new TelegramBotBridge({
      token: "bot-token-123",
      allowedChatId: "999001",
      router,
      egressLogger: egress,
      fetchFn: async (_url, opts) => {
        sentMessages.push(JSON.parse(opts.body));
        return { ok: true, json: async () => ({ ok: true }) };
      },
    });
    const unauth = await tg.handleIncomingText("111222", "que horas são");
    assert.equal(unauth.status, "denied");

    const tgClock = await tg.handleIncomingText("999001", "que horas são");
    assert.equal(tgClock.status, "ok");
    assert.equal(sentMessages.length, 1);

    const tgPower1 = await tg.handleIncomingText("999001", "desligar computador");
    assert.equal(tgPower1.status, "needs_confirmation");
    const tgPower2 = await tg.handleIncomingText("999001", "sim");
    assert.equal(tgPower2.status, "needs_pin");
    const tgPower3 = await tg.handleIncomingText("999001", "4829");
    assert.equal(tgPower3.status, "ok");

    // 2. Mobile PWA server
    const info = await pwa.start();
    const htmlRes = await fetch(`http://127.0.0.1:${info.port}/`);
    assert.equal(htmlRes.status, 200);
    assert.match(await htmlRes.text(), /Ônix Mobile/);

    const badApi = await fetch(`http://127.0.0.1:${info.port}/api/command`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Mobile-Token": "wrong" },
      body: JSON.stringify({ text: "que horas são" }),
    });
    assert.equal(badApi.status, 401);

    const okApi = await fetch(`http://127.0.0.1:${info.port}/api/command`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Mobile-Token": "mobile-pair-token-12345" },
      body: JSON.stringify({ text: "quanto é 2 + 2" }),
    });
    assert.equal(okApi.status, 200);
    const okData = await okApi.json();
    assert.match(okData.reply, /4/);

    // 3. Phone Link (KDE Connect / ADB)
    const ringRes = await controlPairedPhone({
      action: "ring",
      execFileFn: async () => ({ stdout: "" }),
    });
    assert.equal(ringRes.status, "ok");

    const batRes = await controlPairedPhone({
      action: "battery",
      execFileFn: async () => ({ stdout: "  level: 87\n" }),
    });
    assert.match(batRes.reply, /87 por cento/);

    const badLink = await controlPairedPhone({ action: "send_link", url: "http://insecure.local" });
    assert.equal(badLink.status, "denied");

    // 4. Google Calendar / Tasks OAuth
    const calAuth = buildCalendarOAuthUrl({ clientId: "cal-cid" });
    assert.match(calAuth.url, /calendar\.events/);
    const calList = await listTodayEvents({
      accessToken: "cal-tok",
      egressLogger: egress,
      fetchFn: async () => ({
        ok: true,
        json: async () => ({ items: [{ summary: "Reunião Ônix" }] }),
      }),
    });
    assert.equal(calList.status, "ok");
    assert.match(calList.reply, /Reunião Ônix/);

    const taskRes = await createReminderTask({
      title: "Revisar PR",
      accessToken: "cal-tok",
      egressLogger: egress,
      fetchFn: async () => ({ ok: true, json: async () => ({ id: "t1" }) }),
    });
    assert.equal(taskRes.status, "ok");
    assert.match(taskRes.reply, /Revisar PR/);
  } finally {
    await pwa.close();
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
