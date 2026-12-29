import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { EncryptedDatabase } from "../src/db.js";
import { EgressLogger } from "../src/egress_log.js";
import { interpretWithGemini, resetGeminiModelCache } from "../src/integrations/gemini.js";
import {
  containsSensitiveSecret,
  inferMemoryCategory,
  selectRelevantMemories,
} from "../src/memory_retriever.js";
import { loadPlugins } from "../src/plugins_loader.js";
import { executeWithRateLimitRetry, parseRetryAfterMs } from "../src/rate_limit.js";
import { CommandRouter } from "../src/router.js";
import { SecurityGuard } from "../src/security.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, "..", "..");
const CONFIG = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, "config", "default.json"), "utf8"));

function makeTempDir(name) {
  const dir = path.join(ROOT_DIR, "data", `test_phase1_${name}_${Date.now()}_${Math.random().toString(16).slice(2, 6)}`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

test("Fase 1 DB: salva, atualiza sem duplicar, consulta e apaga memórias no SQLCipher", () => {
  const dir = makeTempDir("db");
  const dbPath = path.join(dir, "mem.db");
  const db = new EncryptedDatabase(dbPath, "phase1-secret-sqlcipher-key-32chars");

  try {
    const rawHeader = fs.readFileSync(dbPath).subarray(0, 16).toString("utf8");
    assert.notEqual(rawHeader, "SQLite format 3\u0000");

    const m1 = db.upsertPersonalMemory({
      category: "preference",
      key: "café",
      content: "Prefiro café sem açúcar",
      tags: ["cafe", "bebida"],
    });
    assert.equal(m1.updated, false);
    assert.equal(m1.category, "preference");

    const m1Updated = db.upsertPersonalMemory({
      category: "preference",
      key: "café",
      content: "Prefiro café coado sem açúcar",
    });
    assert.equal(m1Updated.updated, true);
    assert.equal(m1Updated.id, m1.id);

    db.upsertPersonalMemory({ category: "routine", content: "Faço academia toda segunda às 7h" });
    db.upsertPersonalMemory({ category: "project", content: "Projeto ONIX usa Python e Node.js" });
    db.upsertPersonalMemory({ category: "person", content: "Nicoly é minha irmã" });

    assert.equal(db.listPersonalMemories().length, 4);
    assert.equal(db.listPersonalMemories({ category: "project" }).length, 1);

    const exported = db.exportAll();
    assert.equal(exported.personalMemories.length, 4);

    const forgot = db.forgetPersonalMemory({ id: m1.id });
    assert.equal(forgot.deletedCount, 1);
    assert.equal(db.listPersonalMemories().length, 3);

    db.wipeAll();
    assert.equal(db.listPersonalMemories().length, 0);
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Fase 1 Retriever: classifica categorias, bloqueia segredos e filtra apenas o relevante", () => {
  assert.equal(inferMemoryCategory("Eu prefiro tema escuro no editor"), "preference");
  assert.equal(inferMemoryCategory("Todo dia acordo às 6h para treinar"), "routine");
  assert.equal(inferMemoryCategory("O projeto ONIX tem backend em Node.js"), "project");
  assert.equal(inferMemoryCategory("Minha mãe se chama Maria"), "person");

  assert.equal(containsSensitiveSecret("minha chave é AIzaSyAbCdEfGhIjKlMnOpQrStUvWxYz1234"), true);
  assert.equal(containsSensitiveSecret("minha senha é 998877"), true);
  assert.equal(containsSensitiveSecret("eu prefiro café sem açúcar"), false);

  const memories = [
    { id: 1, category: "preference", memory_key: "café", content: "Prefiro café sem açúcar", tags: "cafe,bebida", updated_at: "2026-12-28 10:00:00" },
    { id: 2, category: "routine", memory_key: "", content: "Toda manhã treino academia às 7h", tags: "rotina,academia", updated_at: "2026-12-28 10:01:00" },
    { id: 3, category: "project", memory_key: "ONIX", content: "Projeto ONIX usa PyQt6 e SQLCipher", tags: "projeto,onix,python", updated_at: "2026-12-28 10:02:00" },
    { id: 4, category: "person", memory_key: "Ana", content: "Ana é minha dentista na clínica centro", tags: "pessoa,ana,dentista", updated_at: "2026-12-28 10:03:00" },
    { id: 5, category: "preference", memory_key: "vazamento", content: "minha senha é segredo123", tags: "senha", updated_at: "2026-12-28 10:04:00" },
  ];

  // Pergunta sem relação com nenhuma memória -> 0 memórias enviadas
  const none = selectRelevantMemories(memories, "quanto é 45 vezes 12?");
  assert.equal(none.length, 0);

  // Pergunta sobre o projeto ONIX -> traz projeto, não café/dentista/segredo
  const proj = selectRelevantMemories(memories, "como está o projeto ONIX em python?");
  assert.equal(proj.length, 1);
  assert.equal(proj[0].id, 3);

  // Pergunta sobre dentista -> traz pessoa Ana e nunca vaza item com senha
  const dent = selectRelevantMemories(memories, "quem é minha dentista?");
  assert.equal(dent.length, 1);
  assert.equal(dent[0].id, 4);
  assert.ok(dent.every((m) => m.id !== 5));
});

test("Fase 1 Comandos de voz: lembra disso (1 e 2 passos), o que você sabe sobre mim e esquece isso", async () => {
  const dir = makeTempDir("commands");
  const db = new EncryptedDatabase(path.join(dir, "cmd.db"), "phase1-cmd-secret-key-32chars-ok");
  const egress = new EgressLogger(path.join(dir, "egress.jsonl"));
  const registry = await loadPlugins(path.join(ROOT_DIR, "brain", "plugins"));
  const security = new SecurityGuard();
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
  });

  const send = (text) =>
    router.handleMessage({
      id: `m-${Math.random()}`,
      type: "command",
      text,
      confidence: 0.95,
      speakerVerified: true,
      speakerScore: 0.9,
    });

  try {
    // 1 passo direto
    const r1 = await send("Ônix, lembra disso: eu prefiro música lo-fi para trabalhar");
    assert.equal(r1.status, "ok");
    assert.match(r1.reply, /guardado/i);

    // 2 passos: "lembra disso" -> próxima frase vira memória
    const r2a = await send("lembra disso");
    assert.equal(r2a.status, "ok");
    assert.match(r2a.reply, /o que você quer que eu lembre/i);

    const r2b = await send("Minha rotina tem reunião de equipe toda terça às 10h");
    assert.equal(r2b.status, "ok");
    assert.match(r2b.reply, /rotina/i);

    // Bloqueia senha na memória comum
    const rSecret = await send("lembra que minha senha é 123456");
    assert.equal(rSecret.status, "denied");
    assert.match(rSecret.reply, /cofre seguro/i);

    // "o que você sabe sobre mim?"
    const rList = await send("o que você sabe sobre mim?");
    assert.equal(rList.status, "ok");
    assert.match(rList.reply, /lo-fi/i);
    assert.match(rList.reply, /reunião de equipe/i);

    // "esquece isso" sem termo -> apaga a última memória salva (rotina)
    const rForgetLast = await send("esquece isso");
    assert.equal(rForgetLast.status, "ok");
    assert.match(rForgetLast.reply, /esqueci/i);
    assert.equal(db.listPersonalMemories().length, 1);

    // "esquece" por termo específico
    const rForgetTerm = await send("esquece que eu prefiro música lo-fi");
    assert.equal(rForgetTerm.status, "ok");
    assert.equal(db.listPersonalMemories().length, 0);

    // Salva duas e testa "esquece tudo sobre mim" com confirmação
    await send("lembra que o projeto ONIX é meu assistente");
    await send("lembra que Carlos é meu colega de faculdade");
    assert.equal(db.listPersonalMemories().length, 2);

    const rAllAsk = await send("esquece tudo sobre mim");
    assert.equal(rAllAsk.status, "ok");
    assert.match(rAllAsk.reply, /confirmar/i);
    assert.equal(db.listPersonalMemories().length, 2);

    const rAllConfirm = await send("sim");
    assert.equal(rAllConfirm.status, "ok");
    assert.equal(db.listPersonalMemories().length, 0);
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Fase 1 Privacidade + Gemini: envia ao modelo apenas memórias relevantes e registra no egress_log", async () => {
  const dir = makeTempDir("gemini_mem");
  const db = new EncryptedDatabase(path.join(dir, "g.db"), "phase1-gem-secret-key-32chars-ok");
  const egress = new EgressLogger(path.join(dir, "egress.jsonl"));
  const registry = await loadPlugins(path.join(ROOT_DIR, "brain", "plugins"));
  const security = new SecurityGuard();
  const cfg = structuredClone(CONFIG);
  cfg.integrations.gemini.enabled = true;
  cfg.integrations.gemini.model = "gemini-flash-lite-latest";

  db.upsertPersonalMemory({ category: "project", key: "ONIX", content: "O projeto ONIX usa arquitetura híbrida de voz local" });
  db.upsertPersonalMemory({ category: "preference", key: "comida", content: "Eu odeio coentro na comida" });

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
                    args: { text: "Entendido!" },
                    reply: "Entendido!",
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
  process.env.GEMINI_API_KEY = "test-fake-gemini-key-only-for-mock";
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
    geminiRetryOptions: { maxRetries: 1, baseDelayMs: 1, sleepFn: async () => {} },
  });

  try {
    // 1) Pergunta sobre ONIX -> envia só memória de projeto, NÃO envia memória de coentro
    await router.handleMessage({
      id: "g1",
      type: "command",
      text: "me dê uma dica de arquitetura para o projeto ONIX",
      confidence: 0.95,
      speakerVerified: true,
      speakerScore: 0.9,
    });
    assert.equal(capturedBodies.length, 1);
    const sysPrompt1 = capturedBodies[0].systemInstruction.parts[0].text;
    assert.match(sysPrompt1, /arquitetura híbrida de voz local/);
    assert.doesNotMatch(sysPrompt1, /coentro/);

    // 2) Pergunta neutra -> envia 0 memórias
    await router.handleMessage({
      id: "g2",
      type: "command",
      text: "explique o que é fotossíntese",
      confidence: 0.95,
      speakerVerified: true,
      speakerScore: 0.9,
    });
    assert.equal(capturedBodies.length, 2);
    const sysPrompt2 = capturedBodies[1].systemInstruction.parts[0].text;
    assert.doesNotMatch(sysPrompt2, /Memórias relevantes da usuária:/);
    assert.doesNotMatch(sysPrompt2, /arquitetura híbrida de voz local/);
    assert.doesNotMatch(sysPrompt2, /coentro/);

    const logs = egress.readRecent(10);
    assert.ok(logs.some((l) => l.summary.includes("memoriesSent=1 [project]")));
    assert.ok(logs.some((l) => l.summary.includes("memoriesSent=0")));
  } finally {
    if (prevKey === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = prevKey;
    resetGeminiModelCache();
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Fase 1 Rate limit 429: respeita Retry-After, faz backoff e devolve aviso claro se esgotar", async () => {
  assert.equal(parseRetryAfterMs({ "retry-after": "3" }, { maxWaitMs: 5000 }), 3000);
  assert.equal(parseRetryAfterMs({ "retry-after": "30" }, { maxWaitMs: 5000 }), 5000);

  // Sucesso após 1 erro 429 com espera
  const waits = [];
  let calls = 0;
  const retryOk = await executeWithRateLimitRetry(
    async () => {
      calls += 1;
      if (calls === 1) {
        return { ok: false, status: 429, headers: new Headers({ "retry-after": "2" }) };
      }
      return { ok: true, status: 200 };
    },
    {
      maxRetries: 2,
      baseDelayMs: 500,
      maxWaitMs: 4000,
      sleepFn: async (ms) => waits.push(ms),
    }
  );
  assert.equal(retryOk.response.status, 200);
  assert.equal(retryOk.attempts, 2);
  assert.deepEqual(waits, [2000]);

  // Esgotamento total em interpretWithGemini -> status rate_limited + mensagem clara
  const dir = makeTempDir("rate429");
  const egress = new EgressLogger(path.join(dir, "egress.jsonl"));
  const registry = await loadPlugins(path.join(ROOT_DIR, "brain", "plugins"));
  const cfg = structuredClone(CONFIG);
  cfg.integrations.gemini.enabled = true;
  cfg.integrations.gemini.model = "gemini-flash-lite-latest";
  resetGeminiModelCache();

  const sleeps = [];
  const fetchAlways429 = async (url) => {
    if (String(url).endsWith("/models")) {
      return { ok: true, status: 200, json: async () => ({ models: [] }) };
    }
    return {
      ok: false,
      status: 429,
      headers: new Headers({ "retry-after": "4" }),
      text: async () => "RESOURCE_EXHAUSTED",
    };
  };

  try {
    const res = await interpretWithGemini({
      transcript: "explique buracos negros",
      config: cfg,
      pluginRegistry: registry,
      egressLogger: egress,
      apiKey: "fake-key-for-429-test",
      fetchFn: fetchAlways429,
      retryOptions: {
        maxRetries: 2,
        baseDelayMs: 500,
        maxWaitMs: 4000,
        sleepFn: async (ms) => sleeps.push(ms),
      },
    });
    assert.equal(res.status, "rate_limited");
    assert.equal(res.retryAfterSec, 4);
    assert.match(res.reply, /limite temporário da API do Gemini/i);
    assert.match(res.reply, /429/);
    assert.equal(sleeps.length, 2);
    assert.deepEqual(sleeps, [4000, 4000]);
  } finally {
    resetGeminiModelCache();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
