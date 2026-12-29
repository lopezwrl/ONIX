import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { EncryptedDatabase } from "../src/db.js";
import { EgressLogger } from "../src/egress_log.js";
import { resetGeminiModelCache } from "../src/integrations/gemini.js";
import { MobilePwaServer } from "../src/integrations/mobile_pwa.js";
import { loadPlugins } from "../src/plugins_loader.js";
import { CommandRouter } from "../src/router.js";
import { SecurityGuard } from "../src/security.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, "..", "..");
const CONFIG = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, "config", "default.json"), "utf8"));

function makeTempDir(name) {
  const dir = path.join(ROOT_DIR, "data", `test_phase2_${name}_${Date.now()}_${Math.random().toString(16).slice(2, 6)}`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

test("Fase 2 Modo Visitante: permite comandos públicos e bloqueia memória, e-mail, agenda e arquivos", async () => {
  const dir = makeTempDir("guest");
  const db = new EncryptedDatabase(path.join(dir, "g.db"), "phase2-guest-secret-key-32chars!!");
  const egress = new EgressLogger(path.join(dir, "egress.jsonl"));
  const registry = await loadPlugins(path.join(ROOT_DIR, "brain", "plugins"));
  const security = new SecurityGuard();
  const cfg = structuredClone(CONFIG);
  cfg.integrations.gemini.enabled = false;

  db.upsertPersonalMemory({ category: "project", key: "ONIX", content: "Projeto secreto ONIX" });

  const router = new CommandRouter({
    config: cfg,
    rootDir: ROOT_DIR,
    db,
    security,
    pluginRegistry: registry,
    egressLogger: egress,
    dryRun: true,
  });

  const sendGuest = (text) =>
    router.handleMessage({
      id: `guest-${Math.random()}`,
      type: "command",
      text,
      confidence: 0.9,
      speakerVerified: false,
      speakerScore: 0.15,
      actorRole: "guest",
      authMethod: "none",
    });

  try {
    // Public commands work in guest mode
    const timeRes = await sendGuest("que horas são");
    assert.equal(timeRes.status, "ok");
    assert.equal(timeRes.actorRole, "guest");

    const calcRes = await sendGuest("quanto é 7 mais 5");
    assert.equal(calcRes.status, "ok");
    assert.equal(calcRes.actorRole, "guest");
    assert.match(calcRes.reply, /12/);

    // Memory blocked
    const memRead = await sendGuest("o que você sabe sobre mim?");
    assert.equal(memRead.status, "denied");
    assert.equal(memRead.actorRole, "guest");
    assert.match(memRead.reply, /visitante/i);

    const memWrite = await sendGuest("lembra disso: sou visitante");
    assert.equal(memWrite.status, "denied");
    assert.equal(db.listPersonalMemories().length, 1);

    const memListWs = await router.handleMessage({ id: "ml1", type: "memory_list", actorRole: "guest" });
    assert.equal(memListWs.status, "denied");

    const histListWs = await router.handleMessage({ id: "hl1", type: "history_list", actorRole: "guest" });
    assert.equal(histListWs.status, "denied");

    // E-mail blocked
    const emailRes = await sendGuest("ler meus e-mails");
    assert.equal(emailRes.status, "denied");
    assert.match(emailRes.reply, /e-mails/i);

    // Files & folders blocked
    const folderRes = await sendGuest("abrir pasta documentos");
    assert.equal(folderRes.status, "denied");
    assert.match(folderRes.reply, /arquivos|pastas/i);

    // Calendar blocked
    const calRes = await sendGuest("minha agenda de hoje");
    assert.equal(calRes.status, "denied");
    assert.match(calRes.reply, /agenda/i);

    // High-risk system action blocked
    const powerRes = await sendGuest("desligar computador");
    assert.equal(powerRes.status, "denied");

    // Guest conversation does NOT pollute owner's conversationHistory
    assert.equal(router.conversationHistory.length, 0);
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Fase 2 Modo Visitante + Gemini: não envia memória, agenda, histórico nem plugins privados ao modelo", async () => {
  const dir = makeTempDir("guest_gemini");
  const db = new EncryptedDatabase(path.join(dir, "gg.db"), "phase2-guest-gem-secret-32chars!!");
  const egress = new EgressLogger(path.join(dir, "egress.jsonl"));
  const registry = await loadPlugins(path.join(ROOT_DIR, "brain", "plugins"));
  const security = new SecurityGuard();
  const cfg = structuredClone(CONFIG);
  cfg.integrations.gemini.enabled = true;
  cfg.integrations.gemini.model = "gemini-flash-lite-latest";

  db.upsertPersonalMemory({ category: "project", key: "ONIX", content: "Chave arquitetural privada do ONIX" });

  const capturedBodies = [];
  const fakeFetch = async (_url, opts) => {
    capturedBodies.push(JSON.parse(opts.body));
    return {
      ok: true,
      status: 200,
      json: async () => ({
        candidates: [
          {
            content: {
              parts: [
                {
                  text: JSON.stringify({
                    pluginName: "answer",
                    args: { text: "A lua orbita a Terra." },
                    reply: "A lua orbita a Terra.",
                  }),
                },
              ],
            },
          },
        ],
      }),
    };
  };

  const prevKey = process.env.GEMINI_API_KEY;
  process.env.GEMINI_API_KEY = "fake-key-for-guest-gemini-test";
  resetGeminiModelCache();

  const router = new CommandRouter({
    config: cfg,
    rootDir: ROOT_DIR,
    db,
    security,
    pluginRegistry: registry,
    egressLogger: egress,
    fetchFn: fakeFetch,
    dryRun: true,
    geminiRetryOptions: { maxRetries: 0, sleepFn: async () => {} },
  });
  router.conversationHistory.push({ role: "user", text: "Segredo privado do dono" });

  try {
    const res = await router.handleMessage({
      id: "gg1",
      type: "command",
      text: "me explique a lua",
      confidence: 0.95,
      speakerVerified: false,
      actorRole: "guest",
    });
    assert.equal(res.status, "ok");
    assert.equal(res.actorRole, "guest");
    assert.equal(capturedBodies.length, 1);

    const reqBody = capturedBodies[0];
    const sysPrompt = reqBody.systemInstruction.parts[0].text;
    assert.match(sysPrompt, /MODO VISITANTE ATIVO/);
    assert.doesNotMatch(sysPrompt, /Chave arquitetural privada/);
    assert.doesNotMatch(sysPrompt, /"personal_memory"/);
    assert.doesNotMatch(sysPrompt, /"email_send"/);
    assert.doesNotMatch(sysPrompt, /"desktop_file"/);
    assert.equal(reqBody.contents.length, 1);
    assert.doesNotMatch(JSON.stringify(reqBody.contents), /Segredo privado do dono/);

    const logs = egress.readRecent(5);
    assert.ok(logs.some((l) => l.summary.includes("role=guest") && l.summary.includes("memoriesSent=0")));
  } finally {
    if (prevKey === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = prevKey;
    resetGeminiModelCache();
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Fase 2 Ações Sensíveis: dono aprova no celular (Mobile PWA) como alternativa ao PIN e PC consulta status", async () => {
  const dir = makeTempDir("mobile_approve");
  const db = new EncryptedDatabase(path.join(dir, "ma.db"), "phase2-mobile-secret-key-32chars!");
  const egress = new EgressLogger(path.join(dir, "egress.jsonl"));
  const registry = await loadPlugins(path.join(ROOT_DIR, "brain", "plugins"));
  const security = new SecurityGuard();
  const cfg = structuredClone(CONFIG);
  cfg.integrations.gemini.enabled = false;
  cfg.security.challenge_phrase_for_high_risk = false;

  const router = new CommandRouter({
    config: cfg,
    rootDir: ROOT_DIR,
    db,
    security,
    pluginRegistry: registry,
    egressLogger: egress,
    dryRun: true,
  });

  const pwaToken = "mobile-test-token-1234567890";
  const pwa = new MobilePwaServer({ host: "127.0.0.1", port: 0, token: pwaToken, router });
  const info = await pwa.start();
  router.mobilePwaInfo = info;

  try {
    // 1. Owner starts a high-risk sensitive action on PC
    const req1 = await router.handleMessage({
      id: "pc-h1",
      type: "command",
      text: "desligar computador",
      speakerVerified: true,
      actorRole: "owner",
    });
    assert.equal(req1.status, "needs_confirmation");

    const req2 = await router.handleMessage({
      id: "pc-h2",
      type: "confirm",
      requestId: req1.requestId,
      confirmed: true,
    });
    assert.equal(req2.status, "needs_pin");
    assert.equal(req2.mobileApprovalAvailable, true);
    assert.match(req2.reply, /celular|Ônix Mobile/i);

    // 2. Unauthenticated mobile request is blocked (401)
    const unauth = await fetch(`http://127.0.0.1:${info.port}/api/pending`);
    assert.equal(unauth.status, 401);

    // 3. Paired mobile lists pending approval
    const pendingRes = await fetch(`http://127.0.0.1:${info.port}/api/pending`, {
      headers: { "X-Mobile-Token": pwaToken },
    });
    assert.equal(pendingRes.status, 200);
    const pendingData = await pendingRes.json();
    assert.equal(pendingData.pending.length, 1);
    assert.equal(pendingData.pending[0].requestId, req2.requestId);

    // 4. Owner approves on phone
    const approveRes = await fetch(`http://127.0.0.1:${info.port}/api/approve`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Mobile-Token": pwaToken },
      body: JSON.stringify({ requestId: req2.requestId, approved: true }),
    });
    assert.equal(approveRes.status, 200);
    const approveData = await approveRes.json();
    assert.equal(approveData.status, "ok");
    assert.equal(approveData.approvedVia, "mobile_pwa");

    // 5. PC queries pending_status and sees resolved action
    const statusRes = await router.handleMessage({
      id: "pc-st",
      type: "pending_status",
      requestId: req2.requestId,
    });
    assert.equal(statusRes.status, "resolved");
    assert.equal(statusRes.resolution, "approved");
    assert.equal(statusRes.via, "mobile_pwa");

    // 6. Confirmation is audited in SQLCipher
    const exported = db.exportAll();
    assert.ok(exported.confirmations.some((c) => c.confirmation_type === "mobile_pwa" && c.confirmed === 1));
  } finally {
    await pwa.close();
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
