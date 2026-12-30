import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { extractRecentLogErrors, redactDiagnosticText } from "../plugins/self_diagnostics.js";
import { EncryptedDatabase } from "../src/db.js";
import { EgressLogger } from "../src/egress_log.js";
import { loadPlugins } from "../src/plugins_loader.js";
import { CommandRouter } from "../src/router.js";
import { SecurityGuard } from "../src/security.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, "..", "..");
const CONFIG = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, "config", "default.json"), "utf8"));

function makeTempDir(name) {
  const dir = path.join(ROOT_DIR, "data", `test_diag_${name}_${Date.now()}_${Math.random().toString(16).slice(2, 6)}`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

test("Self Diagnostics: detecta erros nos logs/banco, redige segredos e bloqueia visitante", async () => {
  const dir = makeTempDir("diag");
  fs.mkdirSync(path.join(dir, "logs"), { recursive: true });
  fs.writeFileSync(
    path.join(dir, "logs", "onix.log"),
    "2026-12-30 INFO started\n2026-12-30 ERROR falha no TTS com chave AIzaSySecretMustBeRedacted123456\n",
    "utf8"
  );

  const errs = extractRecentLogErrors(dir, 5);
  assert.equal(errs.length, 1);
  assert.equal(errs[0].detail.includes("AIzaSySecret"), false);
  assert.match(errs[0].detail, /\[REDACTED\]/);
  assert.equal(redactDiagnosticText("token=supersecret123").includes("supersecret123"), false);

  const db = new EncryptedDatabase(path.join(dir, "d.db"), "self-diag-secret-key-32chars!!!!!");
  const egress = new EgressLogger(path.join(dir, "egress.jsonl"));
  const registry = await loadPlugins(path.join(ROOT_DIR, "brain", "plugins"));
  const security = new SecurityGuard();
  const cfg = structuredClone(CONFIG);
  cfg.integrations.gemini.enabled = false;

  const router = new CommandRouter({
    config: cfg,
    rootDir: dir,
    db,
    security,
    pluginRegistry: registry,
    egressLogger: egress,
    dryRun: true,
  });

  try {
    const rOwner = await router.handleMessage({
      id: "sd-1",
      type: "command",
      text: "se auto diagnostica",
      confidence: 0.96,
      speakerVerified: true,
      actorRole: "owner",
    });
    assert.equal(rOwner.status, "ok");
    assert.match(rOwner.reply, /Autodiagnóstico do Ônix/i);
    assert.match(rOwner.reply, /onix\.log/);
    assert.equal(rOwner.reply.includes("AIzaSySecret"), false);

    // Guest mode blocked
    const rGuest = await router.handleMessage({
      id: "sd-g",
      type: "command",
      text: "auto diagnóstico",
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
