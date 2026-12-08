import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import WebSocket from "ws";

import { EncryptedDatabase } from "../src/db.js";
import { EgressLogger } from "../src/egress_log.js";
import { buildOAuthPkceRequest, sendEmailOAuth } from "../src/integrations/email_oauth.js";
import { interpretWithGemini, resetGeminiModelCache } from "../src/integrations/gemini.js";
import { buildCalendarOAuthUrl, createReminderTask, listTodayEvents } from "../src/integrations/google_calendar.js";
import { interpretWithLocalLLM } from "../src/integrations/local_llm.js";
import { MobilePwaServer } from "../src/integrations/mobile_pwa.js";
import { controlPairedPhone } from "../src/integrations/phone_link.js";
import { TelegramBotBridge } from "../src/integrations/telegram_bot.js";
import { fetchTikTokAccountSummary } from "../src/integrations/tiktok_api.js";
import { loadPlugins } from "../src/plugins_loader.js";
import { CommandRouter, PENDING_REQUEST_TTL_MS } from "../src/router.js";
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

    let capturedReqBody = null;
    const mockFetch = async (_url, opts) => {
      capturedReqBody = JSON.parse(opts.body);
      return {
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
      };
    };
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
    assert.ok(capturedReqBody.systemInstruction?.parts?.[0]?.text?.includes("Plugins disponíveis"));
    assert.equal(capturedReqBody.contents.length, 1);
    assert.equal(capturedReqBody.contents[0].parts[0].text, "Pedido atual: me diga o horário atual por favor");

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

test("CommandRouter uses suggestedReply for answer plugin and as fallback when reply is empty", async () => {
  const dir = makeTempDir("suggested_reply");
  const db = new EncryptedDatabase(path.join(dir, "brain.db"), "secret-passphrase-123");
  const security = new SecurityGuard({ lockDurationMs: 60000 });
  const egress = new EgressLogger(path.join(dir, "egress.jsonl"));
  const registry = await loadPlugins(path.join(ROOT_DIR, "brain", "plugins"));
  const router = new CommandRouter({
    config: CONFIG,
    rootDir: ROOT_DIR,
    db,
    security,
    egressLogger: egress,
    pluginRegistry: registry,
    dryRun: true,
  });

  try {
    const cmdId1 = db.logHeardCommand({ transcript: "oi", confidence: 0.9, speakerVerified: true, speakerScore: 1 });
    const answerPlugin = registry.get("answer");
    const ansRes = await router._dispatchPlugin({
      id: "1",
      commandId: cmdId1,
      plugin: answerPlugin,
      args: { text: "Texto do plugin" },
      matchedPhrase: "",
      rawTranscript: "oi",
      suggestedReply: "Resposta sugerida natural",
    });
    assert.equal(ansRes.reply, "Resposta sugerida natural");

    const cmdId2 = db.logHeardCommand({ transcript: "teste", confidence: 0.9, speakerVerified: true, speakerScore: 1 });
    const customSilentPlugin = {
      name: "silent_low",
      description: "Silent",
      risk: "low",
      async execute() {
        return { status: "ok", reply: "" };
      },
    };
    const fallbackRes = await router._dispatchPlugin({
      id: "2",
      commandId: cmdId2,
      plugin: customSilentPlugin,
      args: {},
      matchedPhrase: "",
      rawTranscript: "teste",
      suggestedReply: "Fallback amigável",
    });
    assert.equal(fallbackRes.reply, "Fallback amigável");

    const cmdId3 = db.logHeardCommand({ transcript: "que horas são", confidence: 0.9, speakerVerified: true, speakerScore: 1 });
    const clockPlugin = registry.get("clock");
    const clockRes = await router._dispatchPlugin({
      id: "3",
      commandId: cmdId3,
      plugin: clockPlugin,
      args: { mode: "time" },
      matchedPhrase: "",
      rawTranscript: "que horas são",
      suggestedReply: "Não deve sobrescrever",
    });
    assert.notEqual(clockRes.reply, "Não deve sobrescrever");
    assert.ok(clockRes.reply.length > 0);
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Etapa 6: pendingRequests TTL, email CRLF sanitization, PWA prompt, and Telegram two-step pin->challenge", async () => {
  const dir = makeTempDir("etapa6");
  const db = new EncryptedDatabase(path.join(dir, "e6.db"), "etapa6-secret-key-1234567890");
  const security = new SecurityGuard({ maxFailures: 3, lockoutSeconds: 30 });
  const egress = new EgressLogger(path.join(dir, "egress.jsonl"));
  const registry = await loadPlugins(path.join(ROOT_DIR, "brain", "plugins"));
  const cfg = structuredClone(CONFIG);
  cfg.integrations.gemini.enabled = false;
  cfg.security.challenge_phrase_for_high_risk = true;

  assert.equal(PENDING_REQUEST_TTL_MS, 5 * 60 * 1000);

  const router = new CommandRouter({
    config: cfg,
    rootDir: ROOT_DIR,
    db,
    security,
    egressLogger: egress,
    pluginRegistry: registry,
    dryRun: true,
    verifyRemotePin: (pin) => pin === "4829",
  });

  try {
    // 1. pendingRequests TTL expiration on confirm and pin_verify
    const cmdResp = await router.handleMessage({
      id: "ttl-1",
      type: "command",
      text: "desligar computador",
      confidence: 0.95,
      speakerVerified: true,
      speakerScore: 0.9,
    });
    assert.equal(cmdResp.status, "needs_confirmation");
    const pendingConfirm = router.pendingRequests.get(cmdResp.requestId);
    assert.ok(pendingConfirm);
    pendingConfirm.createdAt = Date.now() - PENDING_REQUEST_TTL_MS - 1000;

    const expiredConfirm = await router.handleMessage({
      id: "ttl-2",
      type: "confirm",
      requestId: cmdResp.requestId,
      confirmed: true,
    });
    assert.equal(expiredConfirm.status, "error");
    assert.equal(expiredConfirm.reply, "Solicitação expirada. Peça o comando novamente.");
    assert.equal(router.pendingRequests.has(cmdResp.requestId), false);

    // 2. CRLF header injection sanitization in sendEmailOAuth
    let capturedRawPayload = null;
    const emailRes = await sendEmailOAuth({
      to: "destinatario@example.com\r\nBcc: atacante@evil.com",
      subject: "Relatório\r\nCc: leak@evil.com",
      bodyText: "Corpo do e-mail",
      accessToken: "oauth-tok-123",
      egressLogger: egress,
      fetchFn: async (_url, opts) => {
        capturedRawPayload = JSON.parse(opts.body);
        return { ok: true, json: async () => ({ id: "msg-1" }) };
      },
    });
    assert.equal(emailRes.status, "ok");
    const decodedMime = Buffer.from(capturedRawPayload.raw, "base64url").toString("utf8");
    const [headerSection] = decodedMime.split("\r\n\r\n");
    const headerLines = headerSection.split("\r\n");
    assert.equal(headerLines.length, 3);
    assert.ok(headerLines[0].startsWith("To: "));
    assert.ok(headerLines[1].startsWith("Subject: "));
    assert.equal(headerLines[2], "Content-Type: text/plain; charset=utf-8");

    // 3. Mobile PWA asks user via prompt() for challengeAnswer instead of auto-filling
    const pwa = new MobilePwaServer({
      host: "127.0.0.1",
      port: 0,
      token: "mobile-e6-token-12345",
      router,
    });
    const pwaInfo = await pwa.start();
    try {
      const html = await (await fetch(`http://127.0.0.1:${pwaInfo.port}/`)).text();
      assert.doesNotMatch(html, /challengeAnswer:\s*data\.challengePhrase/);
      assert.match(html, /prompt\(['"]Digite exatamente a frase-desafio:/);
    } finally {
      await pwa.close();
    }

    // 4. Telegram two-step pin -> challenge flow without colliding PIN and challengeAnswer
    const tgSent = [];
    const tg = new TelegramBotBridge({
      token: "bot-token-e6",
      allowedChatId: "777001",
      router,
      egressLogger: egress,
      fetchFn: async (_url, opts) => {
        tgSent.push(JSON.parse(opts.body));
        return { ok: true, json: async () => ({ ok: true }) };
      },
    });

    const step1 = await tg.handleIncomingText("777001", "desligar computador");
    assert.equal(step1.status, "needs_confirmation");

    const step2 = await tg.handleIncomingText("777001", "sim");
    assert.equal(step2.status, "needs_pin");
    assert.ok(step2.challengePhrase);

    const step3 = await tg.handleIncomingText("777001", "4829");
    assert.equal(step3.status, "needs_challenge");
    const pendingChallenge = tg._pendingFlow.get("777001");
    assert.equal(pendingChallenge.type, "challenge");
    assert.equal(pendingChallenge.pinValid, true);

    const step4 = await tg.handleIncomingText("777001", step2.challengePhrase);
    assert.equal(step4.status, "ok");
    assert.equal(tg._pendingFlow.has("777001"), false);

    // Wrong challenge fails even with valid PIN
    await tg.handleIncomingText("777001", "desligar computador");
    const confirmBad = await tg.handleIncomingText("777001", "sim");
    assert.equal(confirmBad.status, "needs_pin");
    await tg.handleIncomingText("777001", "4829");
    const wrongChallenge = await tg.handleIncomingText("777001", "frase errada xyz");
    assert.equal(wrongChallenge.status, "denied");
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Etapa 2: LLM intent router avoids garbage params and tracks sessionState", async () => {
  const dir = makeTempDir("etapa2");
  const db = new EncryptedDatabase(path.join(dir, "etapa2.db"), "super-secret-key-32-chars-minimum");
  const security = new SecurityGuard({ db });
  const egressLogger = new EgressLogger(path.join(dir, "egress.jsonl"));
  const pluginRegistry = await loadPlugins(path.join(ROOT_DIR, "brain", "plugins"));
  const prevKey = process.env.GEMINI_API_KEY;
  process.env.GEMINI_API_KEY = "test-key-etapa2";
  resetGeminiModelCache();
  const seenPrompts = [];

  try {
    const fakeFetch = async (_url, opts) => {
      const body = JSON.parse(opts.body);
      const sys = body.systemInstruction?.parts?.[0]?.text || "";
      seenPrompts.push(sys);
      const userMsg = body.contents.at(-1)?.parts?.[0]?.text || "";
      const payload = /Poderia tocar alguma/i.test(userMsg)
        ? { pluginName: "open_browser", args: { site: "youtube music" }, reply: "" }
        : { pluginName: "media_control", args: { action: "play_pause" }, reply: "" };
      return {
        ok: true,
        status: 200,
        json: async () => ({
          candidates: [{ content: { parts: [{ text: JSON.stringify(payload) }] } }],
        }),
      };
    };

    const router = new CommandRouter({
      config: { integrations: { gemini: { enabled: true, model: "gemini-flash-latest" } } },
      rootDir: dir,
      db,
      security,
      pluginRegistry,
      egressLogger,
      fetchFn: fakeFetch,
      dryRun: true,
    });

    // 1. "Poderia tocar alguma música." goes to Gemini (not stolen by "tocar " substring)
    const r1 = await router.handleMessage({
      id: "e2-1",
      type: "command",
      text: "Poderia tocar alguma música.",
      speakerVerified: true,
    });
    assert.equal(r1.status, "ok");
    assert.doesNotMatch(r1.reply, /Poderia/i);
    assert.match(r1.reply, /music\.youtube\.com/i);
    assert.equal(router.sessionState.currentMedia, "youtube music");

    // 2. "Coloque para tocar." sees currentMedia in sessionState and triggers media_control
    const r2 = await router.handleMessage({
      id: "e2-2",
      type: "command",
      text: "Coloque para tocar.",
      speakerVerified: true,
    });
    assert.equal(r2.status, "ok");
    assert.match(r2.reply, /Mídia: play_pause/);
    assert.match(seenPrompts[1], /Mídia atual: youtube music/);
  } finally {
    if (prevKey === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = prevKey;
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Etapa 3/4: WhatsApp, GitHub repo confirmation, Claude, and project_create", async () => {
  const dir = makeTempDir("etapa3");
  const db = new EncryptedDatabase(path.join(dir, "etapa3.db"), "super-secret-key-32-chars-minimum");
  const security = new SecurityGuard({ db });
  const egressLogger = new EgressLogger(path.join(dir, "egress.jsonl"));
  const pluginRegistry = await loadPlugins(path.join(ROOT_DIR, "brain", "plugins"));
  const prevKey = process.env.GEMINI_API_KEY;
  process.env.GEMINI_API_KEY = "test-key-etapa3";
  resetGeminiModelCache();

  try {
    const fakeFetch = async (_url, opts) => {
      const userMsg = JSON.parse(opts.body).contents.at(-1)?.parts?.[0]?.text || "";
      let payload;
      if (/Manda mensagem/i.test(userMsg)) {
        payload = {
          pluginName: "whatsapp_message",
          args: { recipient: "João", text: "Chego em 10 minutos" },
          reply: "",
        };
      } else if (/repositório/i.test(userMsg)) {
        payload = {
          pluginName: "github_repo",
          args: { name: "meu-projeto-teste", visibility: "private", projectDir: dir },
          reply: "",
        };
      } else {
        payload = { pluginName: "claude_assistant", args: { action: "new_chat" }, reply: "" };
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({
          candidates: [{ content: { parts: [{ text: JSON.stringify(payload) }] } }],
        }),
      };
    };

    const router = new CommandRouter({
      config: { integrations: { gemini: { enabled: true, model: "gemini-flash-latest" } } },
      rootDir: dir,
      db,
      security,
      pluginRegistry,
      egressLogger,
      fetchFn: fakeFetch,
      dryRun: true,
    });

    // 1. WhatsApp asks confirmation repeating recipient + text
    const waAsk = await router.handleMessage({
      id: "e3-wa",
      type: "command",
      text: "Manda mensagem para João: Chego em 10 minutos",
      speakerVerified: true,
    });
    assert.equal(waAsk.status, "needs_confirmation");
    assert.match(waAsk.reply, /João/);
    assert.match(waAsk.reply, /Chego em 10 minutos/);

    // 2. GitHub repo creation asks confirmation repeating repo name + visibility
    const ghAsk = await router.handleMessage({
      id: "e3-gh",
      type: "command",
      text: "Cria um repositório no GitHub chamado meu-projeto-teste",
      speakerVerified: true,
    });
    assert.equal(ghAsk.status, "needs_confirmation");
    assert.match(ghAsk.reply, /meu-projeto-teste/);
    assert.match(ghAsk.reply, /privado/);

    // 3. Claude assistant works
    const claudeRes = await router.handleMessage({
      id: "e3-cl",
      type: "command",
      text: "Abre o Claude e inicia um novo chat",
      speakerVerified: true,
    });
    assert.equal(claudeRes.status, "ok");
    assert.match(claudeRes.reply, /claude\.ai\/new/);

    // 4. project_create creates directory safely
    const projPlugin = pluginRegistry.get("project_create");
    const projRes = await projPlugin.execute({ name: "app-teste", baseDir: dir }, { dryRun: false, config: {} });
    assert.equal(projRes.status, "ok");
    assert.equal(fs.existsSync(path.join(dir, "app-teste", "README.md")), true);
  } finally {
    if (prevKey === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = prevKey;
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
