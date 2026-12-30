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
  const dir = path.join(ROOT_DIR, "data", `test_auto_${name}_${Date.now()}_${Math.random().toString(16).slice(2, 6)}`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

test("Camada A web_research: pesquisa no navegador, resume resultado sanitizado, respeita offline e bloqueia visitante", async () => {
  const dir = makeTempDir("research");
  const db = new EncryptedDatabase(path.join(dir, "wr.db"), "auto-research-secret-key-32chars!");
  const egress = new EgressLogger(path.join(dir, "egress.jsonl"));
  const registry = await loadPlugins(path.join(ROOT_DIR, "brain", "plugins"));
  const security = new SecurityGuard();
  const cfg = structuredClone(CONFIG);
  cfg.integrations.gemini.enabled = false;

  let fetchCalls = 0;
  const fakeFetch = async (url) => {
    fetchCalls += 1;
    if (String(url).includes("wikipedia.org")) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          type: "standard",
          title: "Fotossíntese",
          extract: "<b>Fotossíntese</b> é o processo pelo qual plantas convertem luz solar em energia química.",
          content_urls: { desktop: { page: "https://pt.wikipedia.org/wiki/Fotoss%C3%ADntese" } },
        }),
      };
    }
    return { ok: false, status: 404 };
  };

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
    // 1. Owner research command returns sanitized summary
    const res = await router.handleMessage({
      id: "wr-1",
      type: "command",
      text: "abra uma aba no brave, pesquise sobre fotossíntese e me mostre o resultado assim que acabar",
      confidence: 0.96,
      speakerVerified: true,
      actorRole: "owner",
    });
    assert.equal(res.status, "ok");
    assert.match(res.reply, /Fotossíntese é o processo/);
    assert.equal(res.reply.includes("<b>"), false);
    assert.ok(fetchCalls >= 1);

    // 2. Guest mode blocked
    const gRes = await router.handleMessage({
      id: "wr-g",
      type: "command",
      text: "abra uma aba no brave, pesquise sobre fotossíntese",
      confidence: 0.96,
      speakerVerified: false,
      actorRole: "guest",
    });
    assert.equal(gRes.status, "denied");

    // 3. Offline mode blocks network fetch
    cfg.privacy.offline_only = true;
    const before = fetchCalls;
    const offRes = await router.handleMessage({
      id: "wr-off",
      type: "command",
      text: "pesquise sobre buracos negros e me mostre o resultado",
      confidence: 0.96,
      speakerVerified: true,
      actorRole: "owner",
    });
    assert.equal(offRes.status, "offline");
    assert.equal(fetchCalls, before);
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Camada A media_collector: cria pasta segura, baixa apenas image/* (recusa .exe), avisa autonomia e suporta desfaz isso", async () => {
  const dir = makeTempDir("media");
  const baseSandbox = path.join(dir, "desktop_mock");
  fs.mkdirSync(baseSandbox, { recursive: true });

  const db = new EncryptedDatabase(path.join(dir, "mc.db"), "auto-media-secret-key-32chars!!!");
  const egress = new EgressLogger(path.join(dir, "egress.jsonl"));
  const registry = await loadPlugins(path.join(ROOT_DIR, "brain", "plugins"));
  const security = new SecurityGuard();
  const cfg = structuredClone(CONFIG);
  cfg.integrations.gemini.enabled = false;

  const fakeFetch = async (url) => {
    const u = String(url);
    if (u.includes("commons.wikimedia.org")) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          query: {
            pages: {
              1: { imageinfo: [{ url: "https://upload.wikimedia.org/fake1.jpg", mime: "image/jpeg" }] },
              2: { imageinfo: [{ url: "https://upload.wikimedia.org/malicious.exe", mime: "image/jpeg" }] },
              3: { imageinfo: [{ url: "https://upload.wikimedia.org/fake2.png", mime: "image/png" }] },
            },
          },
        }),
      };
    }
    if (u.endsWith("malicious.exe")) {
      return {
        ok: true,
        status: 200,
        headers: { get: () => "application/x-msdownload" },
        arrayBuffer: async () => Buffer.from("MZ-fake-exe"),
      };
    }
    if (u.endsWith("fake1.jpg")) {
      return {
        ok: true,
        status: 200,
        headers: { get: () => "image/jpeg" },
        arrayBuffer: async () => Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]),
      };
    }
    return {
      ok: true,
      status: 200,
      headers: { get: () => "image/png" },
      arrayBuffer: async () => Buffer.from([0x89, 0x50, 0x4e, 0x47]),
    };
  };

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
    // Direct plugin execution through router _dispatchPlugin with baseDir override
    const plugin = registry.get("media_collector");
    assert.ok(plugin);

    const res = await router._executePlugin({
      id: "mc-1",
      commandId: null,
      plugin,
      args: { folderName: "Fotos_Teste", topic: "gatos", count: 2, downloadImages: true, baseDir: baseSandbox },
      matchedPhrase: "faca uma pasta",
      rawTranscript: "faça uma pasta chamada Fotos_Teste e baixe 2 fotos de gatos",
      autonomyLevel: "avisa",
    });
    assert.equal(res.status, "ok");

    const folderPath = path.join(baseSandbox, "Fotos_Teste");
    assert.equal(fs.existsSync(folderPath), true);
    const createdFiles = fs.readdirSync(folderPath).sort();
    // Only the 2 real image/* files are saved; malicious.exe is strictly rejected
    assert.deepEqual(createdFiles, ["foto_01.jpg", "foto_02.png"]);

    // Undo ("desfaz isso") removes both downloaded images and the newly created folder
    const undoRes = await router.handleMessage({
      id: "mc-undo",
      type: "command",
      text: "desfaz isso",
      confidence: 0.96,
      speakerVerified: true,
      actorRole: "owner",
    });
    assert.equal(undoRes.status, "ok");
    assert.equal(fs.existsSync(folderPath), false);

    // Guest mode blocked
    const gRes = await router.handleMessage({
      id: "mc-guest",
      type: "command",
      text: "faça uma pasta pra mim e baixe fotos aleatórias",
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
