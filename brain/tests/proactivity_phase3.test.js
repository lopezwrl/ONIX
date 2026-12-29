import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { EncryptedDatabase } from "../src/db.js";
import { EgressLogger } from "../src/egress_log.js";
import { loadPlugins } from "../src/plugins_loader.js";
import { isInQuietHours, ProactiveScheduler } from "../src/proactive_scheduler.js";
import { CommandRouter } from "../src/router.js";
import { SecurityGuard } from "../src/security.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, "..", "..");
const CONFIG = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, "config", "default.json"), "utf8"));

function makeTempDir(name) {
  const dir = path.join(ROOT_DIR, "data", `test_phase3_${name}_${Date.now()}_${Math.random().toString(16).slice(2, 6)}`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

test("Fase 3 Quiet Hours: trata janelas noturnas (22:00-07:30) e diurnas (13:00-14:00)", () => {
  assert.equal(isInQuietHours(new Date(2026, 11, 28, 22, 30), "22:00", "07:30"), true);
  assert.equal(isInQuietHours(new Date(2026, 11, 29, 6, 45), "22:00", "07:30"), true);
  assert.equal(isInQuietHours(new Date(2026, 11, 29, 7, 30), "22:00", "07:30"), false);
  assert.equal(isInQuietHours(new Date(2026, 11, 28, 15, 0), "22:00", "07:30"), false);

  assert.equal(isInQuietHours(new Date(2026, 11, 28, 13, 15), "13:00", "14:00"), true);
  assert.equal(isInQuietHours(new Date(2026, 11, 28, 14, 0), "13:00", "14:00"), false);
});

test("Fase 3 ProactiveScheduler: avisa compromissos, entrega resumo diário e respeita silêncio/limites/desligar", async () => {
  const dir = makeTempDir("sched");
  const db = new EncryptedDatabase(path.join(dir, "p3.db"), "phase3-sched-secret-key-32chars!!");
  const cfg = structuredClone(CONFIG);
  cfg.proactivity = {
    enabled: true,
    quiet_hours_start: "22:00",
    quiet_hours_end: "07:30",
    max_interruptions_per_hour: 2,
    max_interruptions_per_day: 3,
    min_cooldown_minutes: 0,
    event_reminder_lead_minutes: 15,
    daily_summary_enabled: true,
    daily_summary_time: "08:30",
    daily_summary_window_minutes: 120,
  };

  try {
    // Evento às 09:00 de 28/12/2026
    const eventStart = new Date(2026, 11, 28, 9, 0, 0).toISOString();
    const eventEnd = new Date(2026, 11, 28, 9, 30, 0).toISOString();
    db.addScheduledEvent({
      summary: "Consulta dentista",
      startIso: eventStart,
      endIso: eventEnd,
      whenLabel: "hoje às 09:00",
    });

    const sched = new ProactiveScheduler({ config: cfg, db });

    // 1) Durante horário de silêncio (23:00) -> 0 alertas
    const quietAlerts = await sched.checkAndCollectAlerts(new Date(2026, 11, 28, 23, 0, 0), { includeOnline: false });
    assert.equal(quietAlerts.length, 0);
    assert.equal(sched.canInterrupt(new Date(2026, 11, 28, 23, 0, 0)).reason, "quiet_hours");

    // 2) Às 08:50 -> 10 min antes do evento + dentro da janela do resumo diário (08:30-10:30)
    const morningAlerts = await sched.checkAndCollectAlerts(new Date(2026, 11, 28, 8, 50, 0), { includeOnline: false });
    assert.equal(morningAlerts.length, 2);
    assert.match(morningAlerts[0], /Consulta dentista/);
    assert.match(morningAlerts[0], /10 minutos/);
    assert.match(morningAlerts[1], /Resumo diário automático/i);

    // 3) Rodar de novo no mesmo minuto não duplica evento nem resumo diário
    const dupAlerts = await sched.checkAndCollectAlerts(new Date(2026, 11, 28, 8, 51, 0), { includeOnline: false });
    assert.equal(dupAlerts.length, 0);

    // 4) Limite por hora (já usou 2 nesta hora) bloqueia 3ª interrupção às 09:10
    assert.equal(sched.canInterrupt(new Date(2026, 11, 28, 9, 10, 0)).reason, "hourly_limit");

    // 5) Na hora seguinte (10:15), permite mais 1 até bater o limite diário (3)
    const ev2Start = new Date(2026, 11, 28, 10, 25, 0).toISOString();
    db.addScheduledEvent({ summary: "Reunião projeto ONIX", startIso: ev2Start, endIso: ev2Start });
    const laterAlerts = await sched.checkAndCollectAlerts(new Date(2026, 11, 28, 10, 15, 0), { includeOnline: false });
    assert.equal(laterAlerts.length, 1);
    assert.match(laterAlerts[0], /Reunião projeto ONIX/);
    assert.equal(sched.canInterrupt(new Date(2026, 11, 28, 12, 0, 0)).reason, "daily_limit");

    // 6) Desligar proatividade bloqueia tudo imediatamente
    sched.setEnabled(false);
    assert.equal(sched.canInterrupt(new Date(2026, 11, 29, 9, 0, 0)).reason, "disabled");
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Fase 3 Esclarecimento + Controle de Proatividade por voz e bloqueio para visitante", async () => {
  const dir = makeTempDir("router_p3");
  const db = new EncryptedDatabase(path.join(dir, "r3.db"), "phase3-router-secret-key-32chars!");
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

  const sendOwner = (text) =>
    router.handleMessage({
      id: `p3-${Math.random()}`,
      type: "command",
      text,
      confidence: 0.95,
      speakerVerified: true,
      actorRole: "owner",
    });

  try {
    // 1) Falta informação -> pergunta e depois executa com a resposta
    const askNote = await sendOwner("anotar");
    assert.equal(askNote.status, "needs_info");
    assert.match(askNote.reply, /o que você quer que eu anote/i);

    const ansNote = await sendOwner("revisar testes da fase 3");
    assert.equal(ansNote.status, "ok");
    assert.match(ansNote.reply, /revisar testes da fase 3/i);
    assert.equal(db.listNotes("fase 3").length, 1);

    // 2) Cancelar pergunta pendente funciona limpo
    const askCal = await sendOwner("marcar compromisso");
    assert.equal(askCal.status, "needs_info");
    const cancelCal = await sendOwner("cancelar");
    assert.equal(cancelCal.status, "ok");
    assert.match(cancelCal.reply, /cancelei/i);

    // 3) Comandos locais de controle de proatividade
    const offRes = await sendOwner("desligar proatividade");
    assert.equal(offRes.status, "ok");
    assert.equal(router.proactiveScheduler.enabled, false);

    const onRes = await sendOwner("ligar proatividade");
    assert.equal(onRes.status, "ok");
    assert.equal(router.proactiveScheduler.enabled, true);

    const quietRes = await sendOwner("horário de silêncio das 21 às 8");
    assert.equal(quietRes.status, "ok");
    assert.equal(router.proactiveScheduler.quietHoursStart, "21:00");
    assert.equal(router.proactiveScheduler.quietHoursEnd, "08:00");

    const sumRes = await sendOwner("resumo diário às 9 horas");
    assert.equal(sumRes.status, "ok");
    assert.equal(router.proactiveScheduler.dailySummaryTime, "09:00");

    const limRes = await sendOwner("limite de 4 interrupções por dia");
    assert.equal(limRes.status, "ok");
    assert.equal(router.proactiveScheduler.maxPerDay, 4);

    // 4) poll_notifications com checkProactive dispara lembrete agendado
    const soonStart = new Date(2026, 11, 28, 15, 10, 0).toISOString();
    db.addScheduledEvent({ summary: "Call com equipe", startIso: soonStart, endIso: soonStart });
    const pollRes = await router.handleMessage({
      id: "poll-p3",
      type: "poll_notifications",
      checkProactive: true,
      now: new Date(2026, 11, 28, 15, 0, 0).toISOString(),
    });
    assert.equal(pollRes.status, "ok");
    assert.ok(pollRes.notifications.some((n) => n.includes("Call com equipe")));

    // 5) Visitante não pode alterar configuração de proatividade
    const guestCfg = await router.handleMessage({
      id: "g-p3",
      type: "proactivity_config",
      actorRole: "guest",
      enabled: false,
    });
    assert.equal(guestCfg.status, "denied");
    assert.equal(router.proactiveScheduler.enabled, true);
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
