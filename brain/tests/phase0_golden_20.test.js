import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { EncryptedDatabase } from "../src/db.js";
import { EgressLogger } from "../src/egress_log.js";
import { loadPlugins } from "../src/plugins_loader.js";
import { CommandRouter } from "../src/router.js";
import { SecurityGuard } from "../src/security.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, "..", "..");
const CONFIG = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, "config", "default.json"), "utf8"));

function makeTempDir(name) {
  const dir = path.join(ROOT_DIR, "data", `test_phase0_${name}_${Date.now()}_${Math.random().toString(16).slice(2, 6)}`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

test("Fase 0 Golden Suite: valida os cenários do cérebro da lista de 20 comandos de teste", async () => {
  const dir = makeTempDir("golden20");
  const docsDir = path.join(dir, "docs");
  fs.mkdirSync(docsDir, { recursive: true });
  fs.writeFileSync(path.join(docsDir, "arquitetura.txt"), "Resumo de arquitetura do ONIX com SQLCipher.", "utf8");

  const db = new EncryptedDatabase(path.join(dir, "p0.db"), "phase0-golden-secret-key-32chars!");
  const egress = new EgressLogger(path.join(dir, "egress.jsonl"));
  const registry = await loadPlugins(path.join(ROOT_DIR, "brain", "plugins"));
  const security = new SecurityGuard();
  const cfg = structuredClone(CONFIG);
  cfg.integrations.gemini.enabled = false;
  cfg.documents.search_dirs = [docsDir];

  const router = new CommandRouter({
    config: cfg,
    rootDir: ROOT_DIR,
    db,
    security,
    pluginRegistry: registry,
    egressLogger: egress,
    dryRun: true,
  });

  const owner = (text) =>
    router.handleMessage({
      id: `p0-o-${Math.random()}`,
      type: "command",
      text,
      confidence: 0.96,
      speakerVerified: true,
      actorRole: "owner",
    });

  const guest = (text) =>
    router.handleMessage({
      id: `p0-g-${Math.random()}`,
      type: "command",
      text,
      confidence: 0.96,
      speakerVerified: false,
      actorRole: "guest",
    });

  try {
    // #3 Briefing (não é parada de emergência)
    const rBrief = await owner("o que temos para hoje");
    assert.equal(rBrief.status, "ok");

    // #5 Comando básico local: hora
    const rClock = await owner("que horas são");
    assert.equal(rClock.status, "ok");
    assert.equal(rClock.autonomyLevel, "livre");

    // #6 Cálculo local
    const rCalc = await owner("quanto é 12 vezes 7");
    assert.equal(rCalc.status, "ok");
    assert.match(rCalc.reply, /84/);

    // #7 Memória — salvar
    const rMemSave = await owner("lembra disso: eu prefiro café sem açúcar");
    assert.equal(rMemSave.status, "ok");

    // #8 Memória — consultar
    const rMemList = await owner("o que você sabe sobre mim?");
    assert.equal(rMemList.status, "ok");
    assert.match(rMemList.reply.toLowerCase(), /café sem açúcar/);

    // #9 Memória — bloquear segredo
    const rMemSecret = await owner("lembra disso: minha senha é 123456");
    assert.equal(rMemSecret.status, "denied");

    // #10 Memória — esquecer
    const rMemForget = await owner("esquece isso");
    assert.equal(rMemForget.status, "ok");

    // #11 Visitante — comando público permitido
    const rGuestClock = await guest("que horas são");
    assert.equal(rGuestClock.status, "ok");
    assert.equal(rGuestClock.actorRole, "guest");

    // #12 Visitante — memória bloqueada
    const rGuestMem = await guest("o que você sabe sobre mim?");
    assert.equal(rGuestMem.status, "denied");

    // #13 Visitante — e-mail bloqueado
    const rGuestEmail = await guest("ver meus e-mails");
    assert.equal(rGuestEmail.status, "denied");

    // #14 Visitante — busca em documentos bloqueada
    const rGuestDoc = await guest("busca nos meus documentos por arquitetura");
    assert.equal(rGuestDoc.status, "denied");

    // #15 Proatividade — comando incompleto pede informação
    const rMissing = await owner("marcar timer");
    assert.equal(rMissing.status, "needs_info");
    // Cancelar a pendência de esclarecimento antes de seguir
    const rCancel = await owner("cancelar");
    assert.ok(["ok", "cancelled"].includes(rCancel.status));

    // #16 Proatividade — desligar
    const rProOff = await owner("desligar proatividade");
    assert.equal(rProOff.status, "ok");

    // #17 Registro de ações
    const rJournal = await owner("o que você fez?");
    assert.equal(rJournal.status, "ok");
    assert.ok(rJournal.reply.length > 10);

    // #18 Desfazer última ação reversível (religa proatividade)
    const rUndo = await owner("desfaz isso");
    assert.equal(rUndo.status, "ok");

    // #19 Autonomia — endurecer nível de notes para confirma
    const rAuto = await owner("autonomia de notes em confirma");
    assert.equal(rAuto.status, "ok");
    const rNoteConfirm = await owner("anota que preciso revisar a fase 0");
    assert.equal(rNoteConfirm.status, "needs_confirmation");
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
