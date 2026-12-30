/**
 * Encrypted memory backup & restore (Phase 6).
 * Uses Node.js built-in AES-256-GCM + scrypt key derivation (zero external deps).
 * Backups stay local in data/backups/ (ignored by .gitignore).
 */

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const BACKUP_FORMAT = "onix-memory-backup-v1";
const SALT_BYTES = 16;
const IV_BYTES = 12;
const KEY_BYTES = 32;

function deriveKey(passphrase, salt) {
  const secret = String(passphrase || "");
  if (secret.length < 8) {
    throw new Error("A chave de backup deve ter pelo menos 8 caracteres.");
  }
  return crypto.scryptSync(secret, salt, KEY_BYTES);
}

export function exportEncryptedMemoryBackup({ db, outputPath, passphrase }) {
  if (!db) throw new Error("Banco de dados indisponível para backup.");
  const memories =
    typeof db.listPersonalMemories === "function" ? db.listPersonalMemories({ limit: 5000 }) : [];
  const events =
    typeof db.listScheduledEvents === "function" ? db.listScheduledEvents("", 500) : [];

  const payload = {
    version: 1,
    exportedAt: new Date().toISOString(),
    personalMemories: memories.map((m) => ({
      category: m.category,
      key: m.memory_key || m.key || "",
      content: m.content,
      tags: Array.isArray(m.tags) ? m.tags : [],
      source: m.source || "backup",
    })),
    scheduledEvents: events,
  };

  const salt = crypto.randomBytes(SALT_BYTES);
  const iv = crypto.randomBytes(IV_BYTES);
  const key = deriveKey(passphrase, salt);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  const plaintext = Buffer.from(JSON.stringify(payload), "utf8");
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();

  const envelope = {
    format: BACKUP_FORMAT,
    kdf: "scrypt",
    cipher: "aes-256-gcm",
    createdAt: payload.exportedAt,
    itemCounts: {
      personalMemories: payload.personalMemories.length,
      scheduledEvents: payload.scheduledEvents.length,
    },
    salt: salt.toString("base64"),
    iv: iv.toString("base64"),
    tag: tag.toString("base64"),
    ciphertext: ciphertext.toString("base64"),
  };

  fs.mkdirSync(path.dirname(outputPath), { recursive: true });
  fs.writeFileSync(outputPath, JSON.stringify(envelope, null, 2), { encoding: "utf8", mode: 0o600 });
  return {
    ok: true,
    outputPath,
    createdAt: envelope.createdAt,
    itemCounts: envelope.itemCounts,
  };
}

export function restoreEncryptedMemoryBackup({ db, inputPath, passphrase }) {
  if (!db) throw new Error("Banco de dados indisponível para restauração.");
  if (!fs.existsSync(inputPath)) {
    throw new Error(`Arquivo de backup não encontrado: ${inputPath}`);
  }
  const envelope = JSON.parse(fs.readFileSync(inputPath, "utf8"));
  if (envelope?.format !== BACKUP_FORMAT || envelope?.cipher !== "aes-256-gcm") {
    throw new Error("Formato de backup inválido ou não suportado.");
  }

  const salt = Buffer.from(String(envelope.salt || ""), "base64");
  const iv = Buffer.from(String(envelope.iv || ""), "base64");
  const tag = Buffer.from(String(envelope.tag || ""), "base64");
  const ciphertext = Buffer.from(String(envelope.ciphertext || ""), "base64");

  const key = deriveKey(passphrase, salt);
  const decipher = crypto.createDecipheriv("aes-256-gcm", key, iv);
  decipher.setAuthTag(tag);

  let decoded;
  try {
    const plain = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");
    decoded = JSON.parse(plain);
  } catch {
    throw new Error("Falha ao descriptografar backup: chave incorreta ou arquivo adulterado.");
  }

  let restoredMemories = 0;
  const mems = Array.isArray(decoded.personalMemories) ? decoded.personalMemories : [];
  for (const item of mems) {
    if (!item?.content) continue;
    db.upsertPersonalMemory({
      category: item.category || "preference",
      key: item.key || "",
      content: item.content,
      tags: Array.isArray(item.tags) ? item.tags : [],
      source: item.source || "backup_restore",
    });
    restoredMemories += 1;
  }

  return {
    ok: true,
    restoredMemories,
    exportedAt: decoded.exportedAt || envelope.createdAt || null,
  };
}

export function listMemoryBackups(backupDir) {
  if (!backupDir || !fs.existsSync(backupDir)) return [];
  return fs
    .readdirSync(backupDir)
    .filter((f) => f.endsWith(".onixbak"))
    .map((f) => {
      const full = path.join(backupDir, f);
      const stat = fs.statSync(full);
      return { name: f, path: full, sizeBytes: stat.size, mtimeMs: stat.mtimeMs };
    })
    .sort((a, b) => b.mtimeMs - a.mtimeMs);
}
