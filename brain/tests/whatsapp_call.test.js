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
import { parseWhatsAppCallTitle, WhatsAppCallMonitor } from "../src/whatsapp_call_monitor.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, "..", "..");
const CONFIG = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, "config", "default.json"), "utf8"));

function makeTempDir(name) {
  const dir = path.join(ROOT_DIR, "data", `test_wacall_${name}_${Date.now()}_${Math.random().toString(16).slice(2, 6)}`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

test("WhatsAppCallMonitor: detecta chamada recebida, ignora chat normal e deduplica alerta", async () => {
  assert.equal(parseWhatsAppCallTitle("WhatsApp"), null);
  assert.equal(parseWhatsAppCallTitle("Brave - Google"), null);

  const parsed = parseWhatsAppCallTitle("Chamada de voz de Maria - WhatsApp");
  assert.ok(parsed);
  assert.equal(parsed.caller, "Maria");

  const detected = [];
  const monitor = new WhatsAppCallMonitor({
    cooldownMs: 30_000,
    listTitlesFn: async () => ["WhatsApp", "Chamada de voz de Maria - WhatsApp"],
    onIncomingCall: (c) => detected.push(c),
  });

  const first = await monitor.pollOnce(1000);
  assert.ok(first);
  assert.equal(detected.length, 1);

  // Same call within cooldown does not spam alerts
  const second = await monitor.pollOnce(5000);
  assert.equal(second, null);
  assert.equal(detected.length, 1);
});

test("WhatsApp Call Router: avisa chamada, atende ou recusa conforme resposta do dono e bloqueia visitante", async () => {
  const dir = makeTempDir("router");
  const db = new EncryptedDatabase(path.join(dir, "wa.db"), "wacall-secret-key-32chars!!!!!!!!");
  const egress = new EgressLogger(path.join(dir, "egress.jsonl"));
  const registry = await loadPlugins(path.join(ROOT_DIR, "brain", "plugins"));
  const security = new SecurityGuard();
  const cfg = structuredClone(CONFIG);
  cfg.integrations.gemini.enabled = false;

  const actionsCalled = [];
  const router = new CommandRouter({
    config: cfg,
    rootDir: dir,
    db,
    security,
    pluginRegistry: registry,
    egressLogger: egress,
    dryRun: true,
  });
  router.callActionFn = async (action) => {
    actionsCalled.push(action);
    return {
      ok: true,
      action,
      reply: action === "answer" ? "Atendi a chamada do WhatsApp." : "Recusei a chamada do WhatsApp.",
    };
  };

  try {
    // 1. Incoming call alerts owner
    const inc1 = await router.handleMessage({ id: "c1", type: "incoming_call", caller: "Maria" });
    assert.equal(inc1.status, "ok");
    assert.match(inc1.reply, /Maria/);
    assert.match(inc1.reply, /atender ou recusar/i);

    // 2. Owner replies "atender"
    const ans = await router.handleMessage({
      id: "c2",
      type: "command",
      text: "atender",
      confidence: 0.96,
      speakerVerified: true,
      actorRole: "owner",
    });
    assert.equal(ans.status, "ok");
    assert.deepEqual(actionsCalled, ["answer"]);

    // 3. Second incoming call -> owner replies "recusar"
    await router.handleMessage({ id: "c3", type: "incoming_call", caller: "João" });
    const dec = await router.handleMessage({
      id: "c4",
      type: "command",
      text: "recusar",
      confidence: 0.96,
      speakerVerified: true,
      actorRole: "owner",
    });
    assert.equal(dec.status, "ok");
    assert.deepEqual(actionsCalled, ["answer", "decline"]);

    // 4. Guest mode cannot answer or decline calls
    const gRes = await router.handleMessage({
      id: "c5",
      type: "command",
      text: "atender chamada",
      confidence: 0.96,
      speakerVerified: false,
      actorRole: "guest",
    });
    assert.equal(gRes.status, "denied");
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
