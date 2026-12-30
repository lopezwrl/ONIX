import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { filterUnusedHeavyCandidates, isProtectedProcess } from "../plugins/process_advisor.js";
import { EncryptedDatabase } from "../src/db.js";
import { EgressLogger } from "../src/egress_log.js";
import { loadPlugins } from "../src/plugins_loader.js";
import { CommandRouter } from "../src/router.js";
import { SecurityGuard } from "../src/security.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, "..", "..");
const CONFIG = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, "config", "default.json"), "utf8"));

function makeTempDir(name) {
  const dir = path.join(ROOT_DIR, "data", `test_proc_${name}_${Date.now()}_${Math.random().toString(16).slice(2, 6)}`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

test("Process Advisor: protege processos críticos do SO, o próprio ONIX e janela ativa; libera apps comuns após confirmação", () => {
  assert.equal(isProtectedProcess("explorer.exe"), true);
  assert.equal(isProtectedProcess("svchost.exe"), true);
  assert.equal(isProtectedProcess("onix.exe"), true);
  assert.equal(isProtectedProcess("node.exe", process.pid), true); // ONIX brain itself!
  assert.equal(isProtectedProcess("Code.exe", 7777, 9999), false); // user app in background CAN be suggested/closed
  assert.equal(isProtectedProcess("Spotify.exe", 4444, 4444), true); // foreground window protected!
  assert.equal(isProtectedProcess("Spotify.exe", 4444, 9999), false);

  const candidates = filterUnusedHeavyCandidates(
    [
      { pid: 100, name: "explorer", ramMb: 600, title: "" },
      { pid: process.pid, name: "node", ramMb: 300, title: "" },
      { pid: 300, name: "brave", ramMb: 800, title: "Active Browser" }, // foreground!
      { pid: 400, name: "Spotify", ramMb: 280, title: "" },
      { pid: 401, name: "Spotify", ramMb: 120, title: "" },
      { pid: 500, name: "Discord", ramMb: 350, title: "" },
      { pid: 600, name: "Notepad", ramMb: 20, title: "" }, // below threshold
    ],
    { minRamMb: 150, foregroundPid: 300 }
  );

  assert.equal(candidates.length, 2);
  assert.equal(candidates[0].name, "Spotify"); // 280 + 120 = 400 MB
  assert.equal(candidates[0].ramMb, 400);
  assert.equal(candidates[1].name, "Discord");
  assert.equal(candidates[1].ramMb, 350);
});

test("Process Advisor Router: pergunta antes de fechar, fecha só após 'sim', cancela com 'não' e bloqueia visitante", async () => {
  const dir = makeTempDir("router");
  const db = new EncryptedDatabase(path.join(dir, "pa.db"), "process-advisor-secret-key-32chr!");
  const egress = new EgressLogger(path.join(dir, "egress.jsonl"));
  const registry = await loadPlugins(path.join(ROOT_DIR, "brain", "plugins"));
  const security = new SecurityGuard();
  const cfg = structuredClone(CONFIG);
  cfg.integrations.gemini.enabled = false;

  const closedBatches = [];
  const router = new CommandRouter({
    config: cfg,
    rootDir: dir,
    db,
    security,
    pluginRegistry: registry,
    egressLogger: egress,
    dryRun: true,
  });
  router.processScannerFn = async () => ({
    foregroundPid: 300,
    processes: [
      { pid: 300, name: "brave", ramMb: 900, title: "Working" },
      { pid: 400, name: "Discord", ramMb: 320, title: "" },
      { pid: 500, name: "Spotify", ramMb: 210, title: "" },
    ],
  });
  router.processCloseFn = async (cands) => {
    closedBatches.push(cands.map((c) => c.name));
    return { closed: cands.map((c) => c.name), skipped: [] };
  };

  const owner = (text) =>
    router.handleMessage({
      id: `pa-${Math.random()}`,
      type: "command",
      text,
      confidence: 0.96,
      speakerVerified: true,
      actorRole: "owner",
    });

  try {
    // 1. Scan asks first (0 closed yet!)
    const rScan = await owner("ver processos desnecessários");
    assert.equal(rScan.status, "ok");
    assert.match(rScan.reply, /Discord/);
    assert.match(rScan.reply, /Posso fechar/i);
    assert.equal(closedBatches.length, 0);

    // 2. Owner says "não" -> keeps all open
    const rNo = await owner("não");
    assert.equal(rNo.status, "ok");
    assert.equal(closedBatches.length, 0);

    // 3. Scan again -> owner says "sim" -> closes ONLY unused candidates
    await owner("gerenciador de tarefas");
    const rYes = await owner("sim");
    assert.equal(rYes.status, "ok");
    assert.deepEqual(closedBatches, [["Discord", "Spotify"]]);

    // 4. Guest mode blocked
    const rGuest = await router.handleMessage({
      id: "pa-g",
      type: "command",
      text: "ver processos desnecessários",
      confidence: 0.96,
      speakerVerified: false,
      actorRole: "guest",
    });
    assert.equal(rGuest.status, "denied");
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
