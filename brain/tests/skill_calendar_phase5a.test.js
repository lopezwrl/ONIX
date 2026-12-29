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
  const dir = path.join(ROOT_DIR, "data", `test_phase5a_${name}_${Date.now()}_${Math.random().toString(16).slice(2, 6)}`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

test("Fase 5A Agenda: fallback local criptografado (criar, listar, cancelar, desfazer) e bloqueio visitante", async () => {
  const dir = makeTempDir("cal");
  const db = new EncryptedDatabase(path.join(dir, "cal.db"), "phase5a-cal-secret-key-32chars!!");
  const egress = new EgressLogger(path.join(dir, "egress.jsonl"));
  const registry = await loadPlugins(path.join(ROOT_DIR, "brain", "plugins"));
  const security = new SecurityGuard();
  const cfg = structuredClone(CONFIG);
  cfg.integrations.gemini.enabled = false;
  cfg.integrations.calendar.enabled = true;

  const prevCalTok = process.env.GOOGLE_CALENDAR_OAUTH_TOKEN;
  delete process.env.GOOGLE_CALENDAR_OAUTH_TOKEN;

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
      id: `cal-${Math.random()}`,
      type: "command",
      text,
      confidence: 0.95,
      speakerVerified: true,
      actorRole: "owner",
    });

  try {
    // 1. Criar compromisso local exige confirmação inicial (risco medium / autonomia confirma)
    const createAsk = await sendOwner("marcar compromisso dentista amanhã às 15h");
    assert.equal(createAsk.status, "needs_confirmation");

    const createDone = await router.handleMessage({
      id: "cal-c1",
      type: "confirm",
      requestId: createAsk.requestId,
      confirmed: true,
    });
    assert.equal(createDone.status, "ok");
    assert.match(createDone.reply, /agenda local criptografada/i);
    assert.match(createDone.reply, /dentista/i);
    assert.equal(db.listScheduledEvents("dentista").length, 1);

    // 2. Consultar próximos compromissos funciona 100% local (sem Google OAuth)
    const listRes = await sendOwner("próximos compromissos");
    assert.equal(listRes.status, "ok");
    assert.match(listRes.reply, /dentista/i);

    // 3. Desfazer criação remove o evento local
    const undoCreate = await sendOwner("desfaz isso");
    assert.equal(undoCreate.status, "ok");
    assert.match(undoCreate.reply, /Desfeito/i);
    assert.equal(db.listScheduledEvents("dentista").length, 0);

    // 4. Recriar, cancelar e desfazer cancelamento (restaura o compromisso!)
    const reCreate = await sendOwner("marcar compromisso reunião sprint amanhã às 10h");
    assert.equal(reCreate.status, "ok");
    assert.equal(db.listScheduledEvents("sprint").length, 1);

    const cancelRes = await sendOwner("cancelar compromisso sprint");
    assert.equal(cancelRes.status, "ok");
    assert.match(cancelRes.reply, /removido da agenda local/i);
    assert.equal(db.listScheduledEvents("sprint").length, 0);

    const undoCancel = await sendOwner("desfaz isso");
    assert.equal(undoCancel.status, "ok");
    assert.match(undoCancel.reply, /restaurei o compromisso/i);
    assert.equal(db.listScheduledEvents("sprint").length, 1);

    // 5. Visitante continua bloqueado
    const guestCal = await router.handleMessage({
      id: "cal-g",
      type: "command",
      text: "cancelar compromisso sprint",
      speakerVerified: false,
      actorRole: "guest",
    });
    assert.equal(guestCal.status, "denied");
    assert.equal(db.listScheduledEvents("sprint").length, 1);
  } finally {
    if (prevCalTok !== undefined) process.env.GOOGLE_CALENDAR_OAUTH_TOKEN = prevCalTok;
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
