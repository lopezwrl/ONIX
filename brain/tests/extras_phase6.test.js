import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { EncryptedDatabase } from "../src/db.js";
import { EgressLogger } from "../src/egress_log.js";
import { TelegramBotBridge } from "../src/integrations/telegram_bot.js";
import {
  exportEncryptedMemoryBackup,
  listMemoryBackups,
  restoreEncryptedMemoryBackup,
} from "../src/memory_backup.js";
import { loadPlugins } from "../src/plugins_loader.js";
import { CommandRouter } from "../src/router.js";
import { SecurityGuard } from "../src/security.js";
import { syncEnvironmentToMemory } from "../src/system_profile.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, "..", "..");
const CONFIG = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, "config", "default.json"), "utf8"));

function makeTempDir(name) {
  const dir = path.join(ROOT_DIR, "data", `test_phase6_${name}_${Date.now()}_${Math.random().toString(16).slice(2, 6)}`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

test("Fase 6 Backup criptografado: exporta AES-256-GCM, bloqueia senha errada/adulteração e restaura em banco limpo", async () => {
  const dir = makeTempDir("backup");
  const db1 = new EncryptedDatabase(path.join(dir, "db1.db"), "phase6-db1-secret-key-32chars!!");
  const db2 = new EncryptedDatabase(path.join(dir, "db2.db"), "phase6-db2-secret-key-32chars!!");
  const backupPath = path.join(dir, "backups", "mem.onixbak");

  try {
    db1.upsertPersonalMemory({
      category: "preference",
      key: "cafe",
      content: "Eu prefiro café sem açúcar",
      tags: ["cafe"],
    });
    db1.upsertPersonalMemory({
      category: "project",
      key: "onix",
      content: "Projeto principal ONIX",
      tags: ["onix"],
    });

    const exp = exportEncryptedMemoryBackup({
      db: db1,
      outputPath: backupPath,
      passphrase: "senha-forte-backup-onix",
    });
    assert.equal(exp.ok, true);
    assert.equal(exp.itemCounts.personalMemories, 2);

    // Plaintext must NEVER appear in the encrypted backup file
    const rawFile = fs.readFileSync(backupPath, "utf8");
    assert.equal(rawFile.includes("café sem açúcar"), false);
    assert.equal(rawFile.includes("Projeto principal ONIX"), false);

    // Wrong passphrase must fail
    assert.throws(
      () => restoreEncryptedMemoryBackup({ db: db2, inputPath: backupPath, passphrase: "senha-errada-123" }),
      /descriptografar/i
    );

    // Tampered ciphertext must fail GCM auth tag verification
    const tamperedPath = path.join(dir, "backups", "tampered.onixbak");
    const env = JSON.parse(rawFile);
    env.ciphertext = Buffer.from("adulterado").toString("base64");
    fs.writeFileSync(tamperedPath, JSON.stringify(env), "utf8");
    assert.throws(
      () => restoreEncryptedMemoryBackup({ db: db2, inputPath: tamperedPath, passphrase: "senha-forte-backup-onix" }),
      /descriptografar/i
    );

    // Restore into fresh DB succeeds
    const restored = restoreEncryptedMemoryBackup({
      db: db2,
      inputPath: backupPath,
      passphrase: "senha-forte-backup-onix",
    });
    assert.equal(restored.ok, true);
    assert.equal(restored.restoredMemories, 2);
    const list2 = db2.listPersonalMemories({ limit: 10 });
    assert.equal(list2.length, 2);
    assert.equal(listMemoryBackups(path.join(dir, "backups")).length, 2);
  } finally {
    db1.close();
    db2.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Fase 6 Modo Offline, Backup por voz, Histórico com ações e bloqueio visitante", async () => {
  const dir = makeTempDir("offline");
  const db = new EncryptedDatabase(path.join(dir, "p6.db"), "phase6-router-secret-key-32chars!");
  const egress = new EgressLogger(path.join(dir, "egress.jsonl"));
  const registry = await loadPlugins(path.join(ROOT_DIR, "brain", "plugins"));
  const security = new SecurityGuard();
  const cfg = structuredClone(CONFIG);
  cfg.integrations.gemini.enabled = true;

  let fetchCalls = 0;
  const fakeFetch = async () => {
    fetchCalls += 1;
    throw new Error("Não deveria chamar a rede no modo offline!");
  };

  const prevKey = process.env.GEMINI_API_KEY;
  process.env.GEMINI_API_KEY = "AIzaSyDummyKeyForOfflineModeTest1234";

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

  const owner = (text) =>
    router.handleMessage({
      id: `p6-${Math.random()}`,
      type: "command",
      text,
      confidence: 0.96,
      speakerVerified: true,
      actorRole: "owner",
    });

  try {
    // 1. Activate offline mode
    const rOn = await owner("ativar modo offline");
    assert.equal(rOn.status, "ok");
    assert.equal(cfg.privacy.offline_only, true);

    // 2. Basic local commands work offline with 0 network calls
    const rClock = await owner("que horas são");
    assert.equal(rClock.status, "ok");
    assert.equal(fetchCalls, 0);

    // 3. Free-form command does NOT call Gemini in offline mode
    const rFree = await owner("me conte uma história sobre estrelas distantes");
    assert.equal(rFree.status, "offline");
    assert.equal(fetchCalls, 0);

    // 4. Backup by voice works locally & is blocked for guests
    const rBak = await owner("fazer backup da memória");
    assert.equal(rBak.status, "ok");
    const rBakGuest = await router.handleMessage({
      id: "p6-g-bak",
      type: "command",
      text: "fazer backup da memória",
      confidence: 0.95,
      speakerVerified: false,
      actorRole: "guest",
    });
    assert.equal(rBakGuest.status, "denied");

    // 5. history_list returns both entries and actions (blocked for guest)
    const rHist = await router.handleMessage({ id: "p6-h", type: "history_list", limit: 20, actorRole: "owner" });
    assert.equal(rHist.status, "ok");
    assert.ok(Array.isArray(rHist.entries));
    assert.ok(Array.isArray(rHist.actions));

    // 6. Deactivate offline mode
    const rOff = await owner("desativar modo offline");
    assert.equal(rOff.status, "ok");
    assert.equal(cfg.privacy.offline_only, false);

    // 7. Reply mode: switch to chat-only and back to voice
    const rChatOnly = await owner("só responder pelo chat");
    assert.equal(rChatOnly.status, "ok");
    assert.equal(rChatOnly.controlAction, "reply_chat_only");

    const rVoiceBack = await owner("pode falar de novo");
    assert.equal(rVoiceBack.status, "ok");
    assert.equal(rVoiceBack.controlAction, "reply_voice_on");

    // 8. Auto OS account detection: resolves owner_name='auto' to local OS user, keeps developer_name='Loreny'
    assert.notEqual(cfg.profile.owner_name, "auto");
    assert.ok(cfg.profile.owner_name.length > 0);
    assert.equal(cfg.profile.developer_name, "Loreny");
    const rDev = await owner("quem é sua desenvolvedora");
    assert.equal(rDev.status, "ok");
    assert.match(rDev.reply, /Loreny/);
    assert.ok(rDev.reply.includes(cfg.profile.owner_name));

    // 9. Environment auto-scan syncs non-sensitive machine/projects/devtools to encrypted SQLCipher without duplicating
    const synced1 = syncEnvironmentToMemory(db, {
      os: "win32",
      username: "Suporte",
      hostname: "WORK-PC",
      totalRamGb: 16,
      cpuModel: "Intel Core",
      cpuCores: 8,
      timezone: "America/Fortaleza",
      defaultBrowser: "brave",
      localProjects: [{ name: "ONIX", path: "/tmp/ONIX" }, { name: "frota-inspecao", path: "/tmp/frota" }],
      devTools: ["VS Code", "Git", "Node.js 24"],
    });
    assert.equal(synced1, 3);
    // Running a second time updates in-place (deduplicated)
    syncEnvironmentToMemory(db, {
      os: "win32",
      username: "Suporte",
      hostname: "WORK-PC",
      defaultBrowser: "brave",
      localProjects: [{ name: "ONIX", path: "/tmp/ONIX" }],
      devTools: ["VS Code"],
    });
    const mems = db.listPersonalMemories({ limit: 20 });
    assert.equal(mems.filter((m) => String(m.memory_key || "").startsWith("env:")).length, 3);
  } finally {
    if (prevKey === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = prevKey;
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Fase 6 Telegram: trava estrita em TELEGRAM_ALLOWED_CHAT_ID, bloqueia egress indevido e aplica rate limit", async () => {
  const dir = makeTempDir("tg");
  const db = new EncryptedDatabase(path.join(dir, "tg.db"), "phase6-tg-secret-key-32chars!!!!!");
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

  let sentCount = 0;
  const bot = new TelegramBotBridge({
    token: "123456:TEST_TOKEN",
    allowedChatId: "999888777",
    router,
    egressLogger: egress,
    fetchFn: async () => {
      sentCount += 1;
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    },
  });
  bot.maxMessagesPerMinute = 2;

  try {
    // Unauthorized chat IDs must be denied with 0 outbound sends
    const rBad = await bot.handleIncomingText("111222333", "que horas são");
    assert.equal(rBad.status, "denied");
    const rEmpty = await bot.handleIncomingText("", "que horas são");
    assert.equal(rEmpty.status, "denied");
    const rSendBad = await bot.sendMessage("111222333", "não deveria enviar");
    assert.equal(rSendBad.status, "denied");
    assert.equal(sentCount, 0);

    // Authorized chat ID works up to rate limit
    const rOk1 = await bot.handleIncomingText("999888777", "que horas são");
    assert.equal(rOk1.status, "ok");
    const rOk2 = await bot.handleIncomingText("999888777", "que horas são");
    assert.equal(rOk2.status, "ok");
    assert.equal(sentCount, 2);

    // 3rd message within same minute hits rate limit
    const rRate = await bot.handleIncomingText("999888777", "que horas são");
    assert.equal(rRate.status, "rate_limited");
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
