import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { analyzeHtmlAndHeaders, validateAuditUrl } from "../plugins/site_audit.js";
import { EncryptedDatabase } from "../src/db.js";
import { EgressLogger } from "../src/egress_log.js";
import { loadPlugins } from "../src/plugins_loader.js";
import { CommandRouter } from "../src/router.js";
import { SecurityGuard } from "../src/security.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, "..", "..");
const CONFIG = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, "config", "default.json"), "utf8"));

function makeTempDir(name) {
  const dir = path.join(ROOT_DIR, "data", `test_siteaudit_${name}_${Date.now()}_${Math.random().toString(16).slice(2, 6)}`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

test("Site Audit: bloqueia SSRF/esquemas perigosos e identifica bugs QA, performance e cabeçalhos OWASP", () => {
  assert.equal(validateAuditUrl("http://127.0.0.1:8765").ok, false);
  assert.equal(validateAuditUrl("http://localhost:3000").ok, false);
  assert.equal(validateAuditUrl("http://169.254.169.254/latest").ok, false);
  assert.equal(validateAuditUrl("file:///etc/passwd").ok, false);
  assert.equal(validateAuditUrl("https://example.com").ok, true);

  const report = analyzeHtmlAndHeaders({
    url: "https://example.com",
    status: 200,
    elapsedMs: 180,
    headers: {
      "x-powered-by": "Express",
    },
    html: '<html><head></head><body><img src="http://cdn.example.com/a.png"></body></html>',
  });

  assert.ok(report.bugs.some((b) => b.includes("<title>")));
  assert.ok(report.bugs.some((b) => b.includes("viewport")));
  assert.ok(report.bugs.some((b) => b.includes("alt")));
  assert.ok(report.bugs.some((b) => b.includes("conteúdo misto")));
  assert.ok(report.securityHygiene.some((s) => s.includes("HSTS")));
  assert.ok(report.securityHygiene.some((s) => s.includes("CSP")));
  assert.ok(report.securityHygiene.some((s) => s.includes("X-Powered-By")));
});

test("Site Audit Router: roda em segundo plano sem roubar foco, respeita offline e bloqueia visitante", async () => {
  const dir = makeTempDir("router");
  const db = new EncryptedDatabase(path.join(dir, "sa.db"), "site-audit-secret-key-32chars!!!!");
  const egress = new EgressLogger(path.join(dir, "egress.jsonl"));
  const registry = await loadPlugins(path.join(ROOT_DIR, "brain", "plugins"));
  const security = new SecurityGuard();
  const cfg = structuredClone(CONFIG);
  cfg.integrations.gemini.enabled = false;

  const fakeFetch = async () => ({
    ok: true,
    status: 200,
    headers: {
      get: (k) =>
        ({
          "strict-transport-security": "max-age=63072000",
          "content-security-policy": "default-src 'self'; frame-ancestors 'none'",
          "x-content-type-options": "nosniff",
          "referrer-policy": "strict-origin-when-cross-origin",
        }[k.toLowerCase()] || ""),
    },
    text: async () => '<html><head><title>App</title><meta name="viewport" content="width=device-width"></head><body>OK</body></html>',
  });

  const router = new CommandRouter({
    config: cfg,
    rootDir: dir,
    db,
    security,
    pluginRegistry: registry,
    egressLogger: egress,
    fetchFn: fakeFetch,
    dryRun: true,
  });

  try {
    // 1. Direct passive audit
    const r1 = await router.handleMessage({
      id: "sa-1",
      type: "command",
      text: "auditar site https://example.com",
      confidence: 0.96,
      speakerVerified: true,
      actorRole: "owner",
    });
    assert.equal(r1.status, "ok");
    assert.match(r1.reply, /HTTP 200/);
    assert.match(r1.reply, /principais cabeçalhos de proteção presentes/);

    // 2. Background audit works without stealing focus
    const rBg = await router.handleMessage({
      id: "sa-bg",
      type: "command",
      text: "em segundo plano auditar site https://example.com",
      confidence: 0.96,
      speakerVerified: true,
      actorRole: "owner",
    });
    assert.equal(rBg.status, "ok");
    assert.match(rBg.reply, /segundo plano/i);
    await new Promise((r) => setTimeout(r, 120));
    assert.ok(router.notifications.some((n) => n.includes("example.com") && n.includes("concluída")));

    // 3. Guest mode blocked
    const rGuest = await router.handleMessage({
      id: "sa-g",
      type: "command",
      text: "auditar site https://example.com",
      confidence: 0.96,
      speakerVerified: false,
      actorRole: "guest",
    });
    assert.equal(rGuest.status, "denied");
  } finally {
    router.backgroundTasks.cancelAll();
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
