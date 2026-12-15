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
import { buildCalendarOAuthUrl, createReminderTask, listTodayEvents, listUpcomingEvents } from "../src/integrations/google_calendar.js";
import { interpretWithLocalLLM } from "../src/integrations/local_llm.js";
import { MobilePwaServer } from "../src/integrations/mobile_pwa.js";
import { controlPairedPhone } from "../src/integrations/phone_link.js";
import { TelegramBotBridge } from "../src/integrations/telegram_bot.js";
import { fetchTikTokAccountSummary } from "../src/integrations/tiktok_api.js";
import { loadPlugins } from "../src/plugins_loader.js";
import { resetBriefingCache } from "../src/briefing.js";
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

    // 5. brightness, desktop_file, email_compose, and pc_health
    const brightPlugin = pluginRegistry.get("brightness");
    const bRes = await brightPlugin.execute({ action: "down" }, { dryRun: true, transcript: "abaixar brilho" });
    assert.equal(bRes.status, "ok");
    assert.match(bRes.reply, /Brilho diminuído/);

    const deskPlugin = pluginRegistry.get("desktop_file");
    const dRes = await deskPlugin.execute(
      { filename: "resumo_abnt", content: "Resumo completo sobre IA." },
      { dryRun: false, desktopDir: dir }
    );
    assert.equal(dRes.status, "ok");
    assert.equal(fs.existsSync(path.join(dir, "resumo_abnt.txt")), true);

    const emailPlugin = pluginRegistry.get("email_compose");
    const eRes = await emailPlugin.execute(
      { to: "equipe@exemplo.com", subject: "Reunião Semanal", body: "Prezados, segue a pauta." },
      { dryRun: true }
    );
    assert.equal(eRes.status, "ok");
    assert.match(eRes.url, /mail\.google\.com/);
    assert.match(eRes.url, /Reuni%C3%A3o/);

    // 6. Video presentation mode ("estou gravando" / "se apresente")
    const idPlugin = pluginRegistry.get("identity");
    const presRes = await idPlugin.execute(
      {},
      { config: CONFIG, transcript: "estou gravando" }
    );
    assert.equal(presRes.status, "ok");
    assert.match(presRes.reply, /Jarvis/i);
    assert.match(presRes.reply, /escutar alguma música/i);
  } finally {
    if (prevKey === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = prevKey;
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Etapa 7: DB maxRows+WAL compact, EgressLogger trim, CPU pc_health, upcoming calendar, and dynamic briefing", async () => {
  const dir = makeTempDir("jarvis_upgrade");
  const db = new EncryptedDatabase(path.join(dir, "brain.db"), "secret-passphrase-123");
  const egress = new EgressLogger(path.join(dir, "egress.jsonl"), { maxBytes: 500 });
  const security = new SecurityGuard({ lockDurationMs: 60000 });
  const pluginRegistry = await loadPlugins(path.resolve(__dirname, "..", "plugins"));

  try {
    // 1. DB maxRows + compact + cascade
    for (let i = 0; i < 8; i += 1) {
      const cid = db.logHeardCommand({ transcript: `cmd ${i}`, confidence: 0.9, speakerVerified: true, speakerScore: 0.9 });
      db.logExecutedAction({ commandId: cid, actionName: "clock", riskLevel: "low", status: "ok", resultText: "ok" });
    }
    const deleted = db.purgeOlderThan(30, 3);
    assert.ok(deleted >= 5);
    assert.equal(db.getRecentHistory(20).length, 3);

    // 2. EgressLogger size cap trimming
    for (let i = 0; i < 10; i += 1) {
      egress.log({ destination: "https://example.com", category: "test", summary: `item-${i}` });
    }
    assert.ok(fs.statSync(egress.logPath).size <= 600);

    // 3. pc_health includes CPU %
    const pcHealth = pluginRegistry.get("pc_health");
    const hpRes = await pcHealth.execute({}, { dryRun: true, transcript: "como esta a cpu", execFileFn: async () => ({ stdout: "" }) });
    assert.equal(hpRes.status, "ok");
    assert.match(hpRes.reply, /Processador em \d+ por cento/);

    // 4. listUpcomingEvents calculates days remaining ("faltam X dias")
    const baseNow = new Date("2026-12-14T10:00:00");
    const upRes = await listUpcomingEvents({
      daysAhead: 30,
      query: "Dentista",
      accessToken: "cal-tok",
      egressLogger: egress,
      now: baseNow,
      fetchFn: async () => ({
        ok: true,
        json: async () => ({
          items: [
            { summary: "Reunião GitHub", start: { dateTime: "2026-12-15T09:00:00" } },
            { summary: "Consulta Dentista", start: { dateTime: "2026-12-18T14:00:00" } },
          ],
        }),
      }),
    });
    assert.equal(upRes.status, "ok");
    assert.match(upRes.reply, /faltam 4 dias/i);

    // 5. Dynamic wake_greeting varies across consecutive wakes and recognizes developer
    const router = new CommandRouter({
      config: { profile: { assistant_name: "Ônix", owner_name: "Loreny" }, integrations: { gemini: { enabled: false } } },
      rootDir: dir,
      db,
      security,
      pluginRegistry,
      egressLogger: egress,
      dryRun: false,
    });
    const g1 = await router.handleMessage({ id: "g1", type: "wake_greeting", isFirstWake: true });
    const g2 = await router.handleMessage({ id: "g2", type: "wake_greeting", isFirstWake: false });
    const g3 = await router.handleMessage({ id: "g3", type: "wake_greeting", isFirstWake: false });
    assert.equal(g1.status, "ok");
    assert.equal(g1.isGreeting, true);
    assert.match(g1.reply, /Loreny|senhora|desenvolvedora/i);
    assert.doesNotMatch(g1.reply, /RAM|São Paulo/i);
    assert.notEqual(g1.reply, g2.reply);
    assert.notEqual(g2.reply, g3.reply);
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Etapa 8: real explanation beats placeholder intro, Piauí default location, and daily tasks+emails briefing", async () => {
  const dir = makeTempDir("etapa8_ux");
  const db = new EncryptedDatabase(path.join(dir, "brain.db"), "secret-passphrase-123");
  const egress = new EgressLogger(path.join(dir, "egress.jsonl"));
  const security = new SecurityGuard({ lockDurationMs: 60000 });
  const pluginRegistry = await loadPlugins(path.resolve(__dirname, "..", "plugins"));
  const prevEmailToken = process.env.EMAIL_OAUTH_TOKEN;
  const prevCalToken = process.env.GOOGLE_CALENDAR_OAUTH_TOKEN;
  resetBriefingCache();

  try {
    const router = new CommandRouter({
      config: {
        profile: { assistant_name: "Ônix", owner_name: "Loreny", city: "auto", state: "Piauí", fallback_city: "Teresina" },
        integrations: { gemini: { enabled: false }, email: { enabled: true, provider: "gmail" }, calendar: { enabled: true } },
      },
      rootDir: dir,
      db,
      security,
      pluginRegistry,
      egressLogger: egress,
      dryRun: false,
    });

    // 1. Explanation beats placeholder wrapper "Aqui está a explicação sobre a geometria, senhora."
    const cmdGeo = db.logHeardCommand({ transcript: "me explica o que é geometria", confidence: 0.95, speakerVerified: true, speakerScore: 1 });
    const ansRes = await router._dispatchPlugin({
      id: "geo",
      commandId: cmdGeo,
      plugin: pluginRegistry.get("answer"),
      args: { text: "Geometria é o ramo da matemática que estuda formas, medidas, ângulos e posições no espaço." },
      matchedPhrase: "",
      rawTranscript: "me explica o que é geometria",
      suggestedReply: "Aqui está a explicação sobre a geometria, senhora.",
    });
    assert.match(ansRes.reply, /ramo da matemática/i);
    assert.doesNotMatch(ansRes.reply, /^Aqui está a explicação/i);

    // 2. Weather defaults to IP/Piauí (Teresina), never São Paulo
    let geocodedCity = "";
    router.fetchFn = async (url) => {
      if (url.includes("ipwho.is")) {
        return { ok: true, json: async () => ({ success: true, city: "Teresina", region: "Piauí" }) };
      }
      if (url.includes("geocoding-api")) {
        geocodedCity = decodeURIComponent(url.match(/name=([^&]+)/)?.[1] || "");
        return { ok: true, json: async () => ({ results: [{ name: geocodedCity, latitude: -5.09, longitude: -42.8 }] }) };
      }
      return { ok: true, json: async () => ({ current: { temperature_2m: 32, weather_code: 0 } }) };
    };
    const wxPi = await router.handleMessage({ id: "wx-pi", type: "command", text: "como está o clima hoje", speakerVerified: true });
    assert.equal(wxPi.status, "ok");
    assert.equal(geocodedCity, "Teresina");
    assert.match(wxPi.reply, /Teresina.*32 graus/);

    // 3. "oi ônix, o que temos para hoje" summarizes notes + Google tasks/agenda + Gmail without RAM% dump
    db.addNote("Entregar revisão do projeto Ônix");
    process.env.EMAIL_OAUTH_TOKEN = "mail-tok";
    process.env.GOOGLE_CALENDAR_OAUTH_TOKEN = "cal-tok";
    router.fetchFn = async (url) => {
      if (url.includes("calendar/v3")) {
        return { ok: true, json: async () => ({ items: [{ summary: "Reunião de sprint" }] }) };
      }
      if (url.includes("tasks.googleapis.com")) {
        return { ok: true, json: async () => ({ items: [{ title: "Testar Gmail no Ônix" }] }) };
      }
      if (url.includes("gmail.googleapis.com") && url.includes("messages?")) {
        return { ok: true, json: async () => ({ messages: [{ id: "m1" }] }) };
      }
      if (url.includes("gmail.googleapis.com") && url.includes("/messages/m1")) {
        return {
          ok: true,
          json: async () => ({
            payload: {
              headers: [
                { name: "Subject", value: "Relatório pronto" },
                { name: "From", value: "Equipe <equipe@exemplo.com>" },
              ],
            },
            snippet: "Tudo aprovado",
          }),
        };
      }
      return { ok: false, status: 404, json: async () => ({}) };
    };
    const dayRes = await router.handleMessage({
      id: "day-1",
      type: "command",
      text: "oi ônix, o que temos para hoje?",
      speakerVerified: true,
    });
    assert.equal(dayRes.status, "ok");
    assert.match(dayRes.reply, /Reunião de sprint/);
    assert.match(dayRes.reply, /Testar Gmail no Ônix/);
    assert.match(dayRes.reply, /Entregar revisão do projeto Ônix/);
    assert.match(dayRes.reply, /Relatório pronto/);
    assert.doesNotMatch(dayRes.reply, /RAM|São Paulo/i);

    // 4. Pomodoro focus timer, open_email Gmail URL, and quick_tools dryRun
    const dryRouter = new CommandRouter({
      config: { integrations: { gemini: { enabled: false }, email: { provider: "gmail" } } },
      rootDir: dir,
      db,
      security,
      pluginRegistry,
      egressLogger: egress,
      dryRun: true,
    });
    const foco = await dryRouter.handleMessage({ id: "t-foco", type: "command", text: "modo foco", speakerVerified: true });
    assert.match(foco.reply, /25 minutos/i);
    const gmailOpen = await dryRouter.handleMessage({ id: "g-open", type: "command", text: "abrir gmail", speakerVerified: true });
    assert.match(gmailOpen.reply, /mail\.google\.com/);
    const qt = await dryRouter.handleMessage({ id: "q-lock", type: "command", text: "bloquear tela", speakerVerified: true });
    assert.match(qt.reply, /lock_screen/);

    // 5. Promo/coupon/emoji filtering picks real important emails over ads
    const { fetchUnreadSummary } = await import("../src/integrations/email_oauth.js");
    const filteredMail = await fetchUnreadSummary({
      provider: "gmail",
      accessToken: "tok",
      maxSubjects: 5,
      egressLogger: egress,
      fetchFn: async (url) => {
        if (url.includes("messages?")) {
          return { ok: true, json: async () => ({ messages: [{ id: "promo1" }, { id: "imp1" }] }) };
        }
        if (url.includes("promo1")) {
          return {
            ok: true,
            json: async () => ({
              labelIds: ["UNREAD"],
              payload: { headers: [{ name: "Subject", value: "Use o cupom BEMVINDO15 👀" }, { name: "From", value: "SHEIN" }] },
              snippet: "Desconto imperdível",
            }),
          };
        }
        return {
          ok: true,
          json: async () => ({
            labelIds: ["UNREAD", "IMPORTANT"],
            payload: { headers: [{ name: "Subject", value: "Reserva de Hotel Confirmada" }, { name: "From", value: "Booking <noreply@booking.com>" }] },
            snippet: "Check-in amanhã às 14h",
          }),
        };
      },
    });
    assert.equal(filteredMail.status, "ok");
    assert.deepEqual(filteredMail.subjects, ["Reserva de Hotel Confirmada"]);
    assert.deepEqual(filteredMail.senders, ["Booking"]);

    // 6. "reserva de hotel" triggers broad Gmail search (hotel OR reserva OR hospedagem) including read emails
    const emailPlugin = pluginRegistry.get("email_read");
    let capturedQuery = "";
    const hotelRes = await emailPlugin.execute(
      { mode: "search", query: "reserva de hotel" },
      {
        config: { integrations: { email: { provider: "gmail" } } },
        transcript: "tem alguma reserva de hotel",
        isIntegrationEnabled: () => true,
        egressLogger: egress,
        fetchFn: async (url) => {
          if (url.includes("messages?")) {
            capturedQuery = decodeURIComponent(url.match(/q=([^&]+)/)?.[1] || "");
            return { ok: true, json: async () => ({ messages: [{ id: "h1" }] }) };
          }
          return {
            ok: true,
            json: async () => ({
              labelIds: ["IMPORTANT"],
              payload: { headers: [{ name: "Subject", value: "Confirmação Booking" }, { name: "From", value: "Booking.com" }] },
              snippet: "Check-in 20/12 em Teresina",
            }),
          };
        },
      }
    );
    assert.equal(capturedQuery, "hotel OR reserva OR hospedagem");
    assert.match(hotelRes.reply, /Booking\.com.*Confirmação Booking.*Check-in 20\/12/i);

    // 7. Session trust after first medium confirmation (calendar) + creating real Calendar event on sábado
    const { stripWakePrefix } = await import("../src/plugins_loader.js");
    assert.equal(stripWakePrefix("ônibus marcar na agenda"), "marcar na agenda");

    const postedEvents = [];
    const sessionRouter = new CommandRouter({
      config: { integrations: { gemini: { enabled: false }, calendar: { enabled: true } } },
      rootDir: dir,
      db,
      security,
      pluginRegistry,
      egressLogger: egress,
      dryRun: false,
      fetchFn: async (url, opts) => {
        if (url.includes("calendar/v3/calendars/primary/events") && opts?.method === "POST") {
          postedEvents.push(JSON.parse(opts.body));
          return { ok: true, json: async () => ({ id: "ev-1" }) };
        }
        return { ok: true, json: async () => ({ items: postedEvents }) };
      },
    });
    const firstCal = await sessionRouter.handleMessage({
      id: "c-ask1",
      type: "command",
      text: "marcar um compromisso para sábado dentista",
      speakerVerified: true,
    });
    assert.equal(firstCal.status, "needs_confirmation");
    const confirmedCal = await sessionRouter.handleMessage({
      id: "c-conf1",
      type: "confirm",
      requestId: firstCal.requestId,
      confirmed: true,
    });
    assert.equal(confirmedCal.status, "ok");
    assert.equal(postedEvents.length, 1);
    assert.match(confirmedCal.reply, /sábado/i);

    // Second calendar call in same session runs without asking permission again
    const secondCal = await sessionRouter.handleMessage({
      id: "c-ask2",
      type: "command",
      text: "próximos compromissos",
      speakerVerified: true,
    });
    assert.equal(secondCal.status, "ok");

    // General "Ônix, confira meus compromissos, por favor" must list all upcoming events without filtering by the whole sentence
    const calPlugin = pluginRegistry.get("calendar");
    const listAllRes = await calPlugin.execute(
      { mode: "upcoming" },
      {
        transcript: "onix confira meus compromissos por favor",
        rawTranscript: "Ônix, confira meus compromissos, por favor",
        isIntegrationEnabled: () => true,
        egressLogger: egress,
        fetchFn: async () => ({
          ok: true,
          json: async () => ({
            items: [{ summary: "Dentista", start: { dateTime: new Date(Date.now() + 86400000).toISOString() } }],
          }),
        }),
      }
    );
    assert.equal(listAllRes.status, "ok");
    assert.match(listAllRes.reply, /Dentista/);
  } finally {
    if (prevEmailToken === undefined) delete process.env.EMAIL_OAUTH_TOKEN;
    else process.env.EMAIL_OAUTH_TOKEN = prevEmailToken;
    if (prevCalToken === undefined) delete process.env.GOOGLE_CALENDAR_OAUTH_TOKEN;
    else process.env.GOOGLE_CALENDAR_OAUTH_TOKEN = prevCalToken;
    resetBriefingCache();
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Etapa 9: calendar remembers scheduled events across late-night UTC boundary, sends email confirmation, and email intelligence classifies spam/ads/news", async () => {
  const dir = makeTempDir("etapa9");
  const db = new EncryptedDatabase(path.join(dir, "etapa9.db"), "chave-etapa9-1234567890");
  const egress = new EgressLogger(path.join(dir, "egress.jsonl"));
  const pluginRegistry = await loadPlugins(path.resolve(__dirname, "..", "plugins"));
  const prevEmailToken = process.env.EMAIL_OAUTH_TOKEN;
  const prevCalToken = process.env.GOOGLE_CALENDAR_OAUTH_TOKEN;

  try {
    process.env.EMAIL_OAUTH_TOKEN = "mail-tok";
    process.env.GOOGLE_CALENDAR_OAUTH_TOKEN = "cal-tok";

    // 1. Create event "hotel" with reminders + email notification + DB memory
    const calPlugin = pluginRegistry.get("calendar");
    let capturedCalendarBody = null;
    let capturedSentEmail = false;
    let capturedTimeMin = "";

    const mockFetch = async (url, opts = {}) => {
      if (url.includes("calendar/v3/calendars/primary/events") && opts.method === "POST") {
        capturedCalendarBody = JSON.parse(opts.body);
        assert.match(url, /sendUpdates=all/);
        return {
          ok: true,
          json: async () => ({
            id: "evt-hotel-1",
            summary: capturedCalendarBody.summary,
            start: capturedCalendarBody.start,
            end: capturedCalendarBody.end,
            organizer: { email: "loreny@example.com" },
          }),
        };
      }
      if (url.includes("gmail/v1/users/me/messages/send")) {
        capturedSentEmail = true;
        return { ok: true, json: async () => ({ id: "sent-1" }) };
      }
      if (url.includes("calendar/v3/calendars/primary/events")) {
        capturedTimeMin = new URL(url).searchParams.get("timeMin") || "";
        // Simulate Google Calendar returning empty (e.g. propagation delay) -> local DB memory still finds it!
        return { ok: true, json: async () => ({ items: [] }) };
      }
      return { ok: false, status: 404, json: async () => ({}) };
    };

    const createRes = await calPlugin.execute(
      { mode: "create", title: "", dateText: "" },
      {
        db,
        transcript: "onix marca um compromisso com o nome hotel",
        rawTranscript: "Ônix, marca um compromisso com o nome hotel",
        isIntegrationEnabled: () => true,
        egressLogger: egress,
        fetchFn: mockFetch,
      }
    );
    assert.equal(createRes.status, "ok");
    assert.equal(capturedCalendarBody.summary, "hotel");
    assert.equal(capturedCalendarBody.reminders.useDefault, false);
    assert.equal(capturedCalendarBody.reminders.overrides[0].method, "email");
    assert.equal(capturedSentEmail, true);
    assert.match(createRes.reply, /hotel/i);
    assert.match(createRes.reply, /e-mail/i);

    // Verify DB remembers it
    const saved = db.listScheduledEvents("hotel");
    assert.equal(saved.length, 1);
    assert.equal(saved[0].summary, "hotel");

    // Verify late-night UTC boundary: timeMin uses start of local day, and local memory finds "hotel"
    const queryRes = await calPlugin.execute(
      { mode: "upcoming" },
      {
        db,
        transcript: "tem algum compromisso com o nome hotel na minha agenda",
        rawTranscript: "Tem algum compromisso com o nome hotel na minha agenda?",
        isIntegrationEnabled: () => true,
        egressLogger: egress,
        fetchFn: mockFetch,
      }
    );
    assert.equal(queryRes.status, "ok");
    assert.match(queryRes.reply, /hotel/i);
    assert.ok(capturedTimeMin.length > 0);

    // 2. Email Intelligence: spam vs ads vs important vs user-interest news
    const { classifyEmails } = await import("../src/email_intelligence.js");
    db.addEmailPreference("interest", "inteligência artificial");
    const prefs = db.getEmailPreferences();
    const triage = classifyEmails(
      [
        { sender: "Sorteio Pix", subject: "Pix premiado! Clique aqui urgente", snippet: "Ganhe dinheiro agora", labels: ["UNREAD"] },
        { sender: "Loja X", subject: "Cupom 50% OFF só hoje!", snippet: "Frete grátis e liquidação", labels: ["UNREAD", "CATEGORY_PROMOTIONS"], listUnsubscribe: "<mailto:unsub@lojax.com>" },
        { sender: "Tech Digest", subject: "Novidades de Inteligência Artificial desta semana", snippet: "Resumo diário de IA", labels: ["UNREAD"], listUnsubscribe: "<mailto:unsub@tech.com>" },
        { sender: "GitHub", subject: "Seu código de verificação 2FA", snippet: "Use 123456 para entrar", labels: ["UNREAD", "IMPORTANT"] },
      ],
      prefs
    );
    assert.equal(triage.stats.spamCount, 1);
    assert.equal(triage.stats.adsCount, 1);
    assert.equal(triage.stats.newsCount, 1);
    assert.equal(triage.stats.importantCount, 1);
    assert.equal(triage.importantAndNews.length, 2);
    assert.equal(triage.importantAndNews[0].sender, "GitHub");
    assert.equal(triage.importantAndNews[1].sender, "Tech Digest");

    // 3. email_read plugin set_interest & spam_ads modes
    const emailPlugin = pluginRegistry.get("email_read");
    const interestRes = await emailPlugin.execute(
      { mode: "set_interest", topic: "robótica" },
      { db, transcript: "", isIntegrationEnabled: () => true }
    );
    assert.equal(interestRes.status, "ok");
    assert.ok(db.getEmailPreferences().interests.includes("robótica"));

    // 4. voice_style & answer slow pacing controlActions
    const voiceStylePlugin = pluginRegistry.get("voice_style");
    const slowRes = await voiceStylePlugin.execute({}, { transcript: "onix fale mais pausadamente" });
    assert.equal(slowRes.status, "ok");
    assert.equal(slowRes.controlAction, "tts_speed_slow");

    const normRes = await voiceStylePlugin.execute({ mode: "normal" }, { transcript: "fale normal" });
    assert.equal(normRes.controlAction, "tts_speed_normal");

    const answerPlugin = pluginRegistry.get("answer");
    const pacedAns = await answerPlugin.execute({ text: "1... 2... 3...", pacing: "slow" });
    assert.equal(pacedAns.controlAction, "tts_pace_once_slow");

    // 5. pc_inspect (battery, disk, folders, apps), open_app aliases, and close_app
    const inspectPlugin = pluginRegistry.get("pc_inspect");
    const batRes = await inspectPlugin.execute(
      { mode: "battery" },
      {
        transcript: "quanto de bateria eu ainda tenho",
        execFileFn: async () => ({
          stdout: JSON.stringify({ EstimatedChargeRemaining: 62, EstimatedRunTime: 135, BatteryStatus: 1 }),
        }),
      }
    );
    assert.equal(batRes.status, "ok");
    assert.match(batRes.reply, /62 por cento/);
    assert.match(batRes.reply, /2 horas e 15 minutos/);

    const appsRes = await inspectPlugin.execute(
      { mode: "apps" },
      {
        transcript: "quantos programas instalados",
        systemProfile: { installedApps: { word: "winword", brave: "brave", excel: "excel" } },
      }
    );
    assert.equal(appsRes.status, "ok");
    assert.equal(appsRes.count, 3);
    assert.match(appsRes.reply, /3 atalhos/);

    const openAppPlugin = pluginRegistry.get("open_app");
    const openWord = await openAppPlugin.execute(
      { app: "word" },
      { dryRun: true, transcript: "abrir word", config: { security: { allowlisted_apps: {} } }, systemProfile: { installedApps: {} }, platform: "win32" }
    );
    assert.equal(openWord.status, "ok");
    assert.match(openWord.reply, /winword/i);

    const closeAppPlugin = pluginRegistry.get("close_app");
    const closeWord = await closeAppPlugin.execute(
      { app: "word" },
      { dryRun: true, transcript: "fechar word", platform: "win32" }
    );
    assert.equal(closeWord.status, "ok");
    assert.match(closeWord.reply, /WINWORD/);

    // 6. Phase 1 emotional intelligence, daily persona, companion memories & Wikipedia plugin
    const { analyzeUserMood, getDailyPersonaProfile } = await import("../src/emotion_persona.js");
    const tiredMood = analyzeUserMood("Ônix, estou muito cansada hoje");
    assert.equal(tiredMood.mood, "tired");
    assert.equal(tiredMood.suggestedPacing, "slow");
    const happyMood = analyzeUserMood("Deu certo o projeto, estou muito feliz!");
    assert.equal(happyMood.mood, "happy");
    const persona = getDailyPersonaProfile(new Date("2026-12-14T23:00:00"));
    assert.match(persona.summary, /segunda-feira/);

    db.addCompanionMemory("tired", "Teve um dia longo no trabalho");
    assert.equal(db.listCompanionMemories(2).length, 1);

    const compPlugin = pluginRegistry.get("companion_knowledge");
    const curRes = await compPlugin.execute({ mode: "curiosity" }, { transcript: "me conta uma curiosidade" });
    assert.equal(curRes.status, "ok");
    assert.match(curRes.reply, /Curiosidade do dia:/);
    const wikiRes = await compPlugin.execute(
      { mode: "wikipedia", topic: "Teresina" },
      {
        transcript: "pesquisa na wikipedia sobre Teresina",
        egressLogger: egress,
        fetchFn: async () => ({
          ok: true,
          json: async () => ({ extract: "Teresina é a capital do Piauí. Foi fundada em 1852." }),
        }),
      }
    );
    assert.equal(wikiRes.status, "ok");
    assert.match(wikiRes.reply, /capital do Piauí/);

    // 7. Study mode (add/review/done), voice prosody fusion, routine predictor, repo_context & parallel workflow runner
    const studyAdd = await compPlugin.execute(
      { mode: "study_add", topic: "Estruturas de Dados", notes: "Árvores e Grafos" },
      { db, transcript: "quero estudar estruturas de dados" }
    );
    assert.equal(studyAdd.status, "ok");
    const studyRev = await compPlugin.execute({ mode: "study_review" }, { db, transcript: "o que eu tenho para estudar" });
    assert.match(studyRev.reply, /Estruturas de Dados/);
    const studyDone = await compPlugin.execute({ mode: "study_done", studyId: studyAdd.studyId }, { db, transcript: "" });
    assert.equal(studyDone.status, "ok");

    const prosodyMood = analyzeUserMood("oi onix", { rms: 0.02, wordsPerSec: 1.0, zcr: 0.05 });
    assert.equal(prosodyMood.mood, "tired");

    // Seed 2 distinct past local days at current hour for routine prediction
    const now = new Date();
    const fmtLocalYmd = (dt) =>
      `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, "0")}-${String(dt.getDate()).padStart(2, "0")}`;
    const hh = String(now.getHours()).padStart(2, "0");
    const d1 = `${fmtLocalYmd(new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1))} ${hh}:10:00`;
    const d2 = `${fmtLocalYmd(new Date(now.getFullYear(), now.getMonth(), now.getDate() - 2))} ${hh}:20:00`;
    db.db.prepare(`INSERT INTO executed_actions (action_name, risk_level, args_json, status, created_at) VALUES (?, 'medium', '{}', 'ok', ?)`).run("calendar", d1);
    db.db.prepare(`INSERT INTO executed_actions (action_name, risk_level, args_json, status, created_at) VALUES (?, 'medium', '{}', 'ok', ?)`).run("calendar", d2);

    const { predictUpcomingRoutines } = await import("../src/routine_predictor.js");
    const predicted = predictUpcomingRoutines(db, now);
    assert.ok(predicted.some((p) => p.actionName === "calendar"));

    const repoPlugin = pluginRegistry.get("repo_context");
    const repoRes = await repoPlugin.execute(
      { query: "calendar" },
      { rootDir: path.resolve(__dirname, "..", ".."), transcript: "onde fica calendar no codigo" }
    );
    assert.equal(repoRes.status, "ok");
    assert.match(repoRes.reply, /calendar/i);

    const { runMultiActionWorkflow } = await import("../src/workflow_runner.js");
    const order = [];
    const wfRes = await runMultiActionWorkflow(
      [
        { plugin: { risk: "low" }, action: { args: { id: 1 } } },
        { plugin: { risk: "low" }, action: { args: { id: 2 } } },
      ],
      {
        executeLowRiskStep: async (step) => {
          order.push(step.action.args.id);
          return { reply: `ok-${step.action.args.id}` };
        },
        dispatchRiskyStep: async () => ({ status: "needs_confirmation" }),
      }
    );
    assert.equal(wfRes.haltedForConfirmation, false);
    assert.deepEqual(wfRes.replies, ["ok-1", "ok-2"]);
    assert.deepEqual(order, [1, 2]);

    // 8. Windows media_control (keybd_event) & quick_utilities (currency + clipboard)
    const mediaPlugin = pluginRegistry.get("media_control");
    let capturedPs = "";
    const pauseRes = await mediaPlugin.execute(
      {},
      {
        transcript: "onix parar a musica",
        platform: "win32",
        execFileFn: async (_cmd, args) => {
          capturedPs = String(args?.[4] || "");
          return { stdout: "" };
        },
      }
    );
    assert.equal(pauseRes.status, "ok");
    assert.equal(pauseRes.controlAction, "media_paused");
    assert.match(capturedPs, /0xB3/);

    let skipPs = "";
    const skipTwoRes = await mediaPlugin.execute(
      {},
      {
        transcript: "onix saltar duas musicas",
        platform: "win32",
        execFileFn: async (_cmd, args) => {
          skipPs = String(args?.[4] || "");
          return { stdout: "" };
        },
      }
    );
    assert.equal(skipTwoRes.status, "ok");
    assert.equal(skipTwoRes.count, 2);
    assert.match(skipTwoRes.reply, /Pulando 2 músicas/);
    assert.match(skipPs, /0xB0/);
    assert.match(skipPs, /\$i -lt 2/);

    const utilPlugin = pluginRegistry.get("quick_utilities");
    const currRes = await utilPlugin.execute(
      { mode: "currency", amount: 10, fromCurrency: "USD", toCurrency: "BRL" },
      {
        transcript: "quanto esta 10 dolares",
        egressLogger: egress,
        fetchFn: async () => ({ ok: true, json: async () => ({ rates: { BRL: 58.4 } }) }),
      }
    );
    assert.equal(currRes.status, "ok");
    assert.match(currRes.reply, /58,40 BRL/);

    // 9. open_browser reuses existing tab for music/search unless newTab=true
    const browserPlugin = pluginRegistry.get("open_browser");
    const tabSession = {};
    const firstMusic = await browserPlugin.execute(
      { site: "youtube music", query: "Justin Bieber" },
      { transcript: "toca justin bieber", rawTranscript: "toca Justin Bieber", sessionState: tabSession, dryRun: false, systemProfile: { defaultBrowser: "brave" }, platform: "darwin" }
    );
    assert.equal(firstMusic.reusedTab, false);
    const secondMusic = await browserPlugin.execute(
      { site: "youtube music", query: "Shawn Mendes" },
      { transcript: "toca shawn mendes", rawTranscript: "toca Shawn Mendes", sessionState: tabSession, dryRun: false, systemProfile: { defaultBrowser: "brave" }, platform: "darwin" }
    );
    assert.equal(secondMusic.reusedTab, true);
    assert.match(secondMusic.reply, /na mesma aba/);
    const explicitNewTab = await browserPlugin.execute(
      { site: "youtube music", query: "Coldplay", newTab: true },
      { transcript: "abra uma nova aba e toca coldplay", rawTranscript: "abra uma nova aba e toca Coldplay", sessionState: tabSession, dryRun: false, systemProfile: { defaultBrowser: "brave" }, platform: "darwin" }
    );
    assert.equal(explicitNewTab.reusedTab, false);
  } finally {
    if (prevEmailToken === undefined) delete process.env.EMAIL_OAUTH_TOKEN;
    else process.env.EMAIL_OAUTH_TOKEN = prevEmailToken;
    if (prevCalToken === undefined) delete process.env.GOOGLE_CALENDAR_OAUTH_TOKEN;
    else process.env.GOOGLE_CALENDAR_OAUTH_TOKEN = prevCalToken;
    resetBriefingCache();
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
