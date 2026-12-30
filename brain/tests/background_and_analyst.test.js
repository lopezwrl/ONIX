import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { BackgroundTaskManager } from "../src/background_tasks.js";
import { EncryptedDatabase } from "../src/db.js";
import { EgressLogger } from "../src/egress_log.js";
import { loadPlugins } from "../src/plugins_loader.js";
import { CommandRouter } from "../src/router.js";
import { SecurityGuard } from "../src/security.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, "..", "..");
const CONFIG = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, "config", "default.json"), "utf8"));

function makeTempDir(name) {
  const dir = path.join(ROOT_DIR, "data", `test_bg_${name}_${Date.now()}_${Math.random().toString(16).slice(2, 6)}`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

test("BackgroundTaskManager: executa em paralelo sem travar, notifica ao concluir e cancela sob demanda", async () => {
  const completed = [];
  const mgr = new BackgroundTaskManager({
    maxConcurrent: 2,
    onComplete: (job) => completed.push(job),
  });

  const job1 = mgr.enqueue({
    label: "Pesquisa rápida",
    pluginName: "web_research",
    run: async () => {
      await new Promise((r) => setTimeout(r, 40));
      return { reply: "Resumo pronto!" };
    },
  });
  assert.equal(job1.status, "running");

  const job2 = mgr.enqueue({
    label: "Tarefa longa cancelável",
    pluginName: "project_analyst",
    run: async (signal) => {
      await new Promise((r) => setTimeout(r, 500));
      return { reply: signal.aborted ? "Cancelada" : "Concluída" };
    },
  });
  assert.equal(mgr.cancel(job2.id), true);
  assert.equal(mgr.get(job2.id).status, "cancelled");

  await new Promise((r) => setTimeout(r, 120));
  assert.equal(completed.length, 1);
  assert.equal(completed[0].id, job1.id);
  assert.equal(completed[0].status, "completed");
  assert.equal(completed[0].resultReply, "Resumo pronto!");
});

test("Background Jobs + Project Analyst integrados ao Router (sem roubar foco, notificação automática e bloqueio visitante)", async () => {
  const dir = makeTempDir("router");
  const db = new EncryptedDatabase(path.join(dir, "bg.db"), "bg-analyst-secret-key-32chars!!!!");
  const egress = new EgressLogger(path.join(dir, "egress.jsonl"));
  const registry = await loadPlugins(path.join(ROOT_DIR, "brain", "plugins"));
  const security = new SecurityGuard();
  const cfg = structuredClone(CONFIG);
  cfg.integrations.gemini.enabled = false;

  const fakeFetch = async () => ({
    ok: true,
    status: 200,
    json: async () => ({
      type: "standard",
      title: "TypeScript",
      extract: "TypeScript é um superconjunto tipado de JavaScript.",
    }),
  });

  const router = new CommandRouter({
    config: cfg,
    rootDir: ROOT_DIR,
    db,
    security,
    pluginRegistry: registry,
    egressLogger: egress,
    fetchFn: fakeFetch,
    dryRun: true,
    systemProfile: {
      localProjects: [{ name: "ONIX", path: ROOT_DIR }],
    },
  });

  const owner = (text) =>
    router.handleMessage({
      id: `bg-${Math.random()}`,
      type: "command",
      text,
      confidence: 0.96,
      speakerVerified: true,
      actorRole: "owner",
    });

  try {
    // 1. Project analyst inspects real ONIX project safely
    const rProj = await owner("analisar projeto ONIX");
    assert.equal(rProj.status, "ok");
    assert.match(rProj.reply, /ONIX/i);
    assert.match(rProj.reply, /Python|Node\.js/i);

    // 2. Dispatch web research in background (returns immediately without blocking)
    const rBg = await owner("em segundo plano pesquise sobre TypeScript");
    assert.equal(rBg.status, "ok");
    assert.match(rBg.reply, /segundo plano/i);

    // Wait briefly for background job to finish and push notification
    await new Promise((r) => setTimeout(r, 120));
    assert.ok(router.notifications.some((n) => n.includes("TypeScript") && n.includes("concluída")));

    // 3. Owner checks what ONIX was doing
    const rList = await owner("o que você está fazendo");
    assert.equal(rList.status, "ok");
    assert.match(rList.reply, /TypeScript/i);

    // 4. Guest mode blocked for both background jobs and project analysis
    const rGuestBg = await router.handleMessage({
      id: "bg-guest",
      type: "command",
      text: "em segundo plano analise o projeto ONIX",
      confidence: 0.96,
      speakerVerified: false,
      actorRole: "guest",
    });
    assert.equal(rGuestBg.status, "denied");
  } finally {
    router.backgroundTasks.cancelAll();
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
