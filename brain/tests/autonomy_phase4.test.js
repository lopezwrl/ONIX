import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { AutonomyPolicy } from "../src/autonomy_policy.js";
import { EncryptedDatabase } from "../src/db.js";
import { EgressLogger } from "../src/egress_log.js";
import { loadPlugins } from "../src/plugins_loader.js";
import { CommandRouter } from "../src/router.js";
import { SecurityGuard } from "../src/security.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, "..", "..");
const CONFIG = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, "config", "default.json"), "utf8"));

function makeTempDir(name) {
  const dir = path.join(ROOT_DIR, "data", `test_phase4_${name}_${Date.now()}_${Math.random().toString(16).slice(2, 6)}`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

test("Fase 4 AutonomyPolicy: 4 níveis e recusa enfraquecer proteções existentes", () => {
  const policy = new AutonomyPolicy({
    autonomy: {
      default_safe: "livre",
      actions: {
        notes: "avisa",
        weather: "nunca",
        email_send: "livre", // tentativa insegura deve ser ignorada
        run_shell: "livre", // proibido sempre fica em nunca
      },
    },
  });

  assert.equal(policy.resolve("clock", "low"), "livre");
  assert.equal(policy.resolve("notes", "low"), "avisa");
  assert.equal(policy.resolve("weather", "low"), "nunca");
  assert.equal(policy.resolve("email_send", "high"), "confirma");
  assert.equal(policy.resolve("run_shell", "low"), "nunca");

  assert.equal(policy.setLevel("email_send", "livre", "high").ok, false);
  assert.equal(policy.setLevel("run_shell", "avisa", "low").ok, false);
  assert.equal(policy.setLevel("email_send", "nunca", "high").ok, true);
  assert.equal(policy.resolve("email_send", "high"), "nunca");
});

test("Fase 4 Router: autonomia (livre/avisa/confirma/nunca), registro de ações e desfazer real", async () => {
  const dir = makeTempDir("router_p4");
  const db = new EncryptedDatabase(path.join(dir, "r4.db"), "phase4-router-secret-key-32chars!");
  const egress = new EgressLogger(path.join(dir, "egress.jsonl"));
  const registry = await loadPlugins(path.join(ROOT_DIR, "brain", "plugins"));
  const security = new SecurityGuard();
  const cfg = structuredClone(CONFIG);
  cfg.integrations.gemini.enabled = false;
  cfg.autonomy = {
    default_safe: "livre",
    actions: {
      notes: "avisa",
      calculator: "confirma",
      weather: "nunca",
    },
  };

  const router = new CommandRouter({
    config: cfg,
    rootDir: ROOT_DIR,
    db,
    security,
    pluginRegistry: registry,
    egressLogger: egress,
    dryRun: true,
  });

  const sendOwner = (text) =>
    router.handleMessage({
      id: `p4-${Math.random()}`,
      type: "command",
      text,
      confidence: 0.95,
      speakerVerified: true,
      actorRole: "owner",
    });

  try {
    // 1. 'livre': clock executa direto
    const rLivre = await sendOwner("que horas são");
    assert.equal(rLivre.status, "ok");
    assert.equal(rLivre.autonomyLevel, "livre");

    // 2. 'avisa': notes executa com aviso de autonomia e pode ser desfeito
    const rAvisa = await sendOwner("anotar que revisar autonomia fase 4");
    assert.equal(rAvisa.status, "ok");
    assert.equal(rAvisa.autonomyLevel, "avisa");
    assert.match(rAvisa.autonomyNotice, /Aviso de autonomia/i);
    assert.equal(db.listNotes("autonomia fase 4").length, 1);

    // Desfazer remove a nota recém-criada!
    const undoNote = await sendOwner("desfaz isso");
    assert.equal(undoNote.status, "ok");
    assert.match(undoNote.reply, /Desfeito/i);
    assert.equal(db.listNotes("autonomia fase 4").length, 0);

    // 3. 'confirma': calculator endurecido exige confirmação antes de executar
    const rConfAsk = await sendOwner("quanto é 10 mais 5");
    assert.equal(rConfAsk.status, "needs_confirmation");
    assert.equal(rConfAsk.autonomyLevel, "confirma");
    const rConfYes = await router.handleMessage({
      id: "p4-c",
      type: "confirm",
      requestId: rConfAsk.requestId,
      confirmed: true,
    });
    assert.equal(rConfYes.status, "ok");
    assert.match(rConfYes.reply, /15/);

    // 4. 'nunca': weather bloqueado e registrado no action_journal
    const rNunca = await sendOwner("como está o tempo");
    assert.equal(rNunca.status, "denied");
    assert.equal(rNunca.autonomyLevel, "nunca");

    // 5. Desfazer memória salva e desfazer memória esquecida
    await sendOwner("lembra que eu prefiro café gelado");
    assert.equal(db.listPersonalMemories().length, 1);
    const undoMemSave = await sendOwner("desfazer");
    assert.equal(undoMemSave.status, "ok");
    assert.equal(db.listPersonalMemories().length, 0);

    await sendOwner("lembra que o projeto ONIX é incrível");
    await sendOwner("esquece que o projeto ONIX é incrível");
    assert.equal(db.listPersonalMemories().length, 0);
    const undoMemForget = await sendOwner("desfaz isso");
    assert.equal(undoMemForget.status, "ok");
    assert.equal(db.listPersonalMemories().length, 1);

    // 6. Desfazer toggle de proatividade
    await sendOwner("desligar proatividade");
    assert.equal(router.proactiveScheduler.enabled, false);
    const undoPro = await sendOwner("desfaz isso");
    assert.equal(undoPro.status, "ok");
    assert.equal(router.proactiveScheduler.enabled, true);

    // 7. Consultar registro de ações por voz e por WS
    const journalVoice = await sendOwner("o que você fez");
    assert.equal(journalVoice.status, "ok");
    assert.match(journalVoice.reply, /Últimas/i);

    const journalWs = await router.handleMessage({ id: "j1", type: "action_journal_list", limit: 20 });
    assert.equal(journalWs.status, "ok");
    assert.ok(journalWs.entries.some((e) => e.action_name === "weather" && e.status === "blocked"));
    assert.ok(journalWs.entries.some((e) => e.action_name === "notes" && e.undone === 1));

    // 8. Visitante não acessa desfazer, diário ou configuração de autonomia
    const gUndo = await router.handleMessage({ id: "gu", type: "undo_last", actorRole: "guest" });
    const gJour = await router.handleMessage({ id: "gj", type: "action_journal_list", actorRole: "guest" });
    const gAuto = await router.handleMessage({
      id: "ga",
      type: "autonomy_config",
      actorRole: "guest",
      actionName: "notes",
      level: "livre",
    });
    assert.equal(gUndo.status, "denied");
    assert.equal(gJour.status, "denied");
    assert.equal(gAuto.status, "denied");
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
