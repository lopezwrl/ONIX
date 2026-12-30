import path from "node:path";
import { exportEncryptedMemoryBackup, listMemoryBackups } from "../src/memory_backup.js";

function normalize(t) {
  return String(t || "")
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "");
}

export default {
  name: "memory_backup",
  description: "Cria e lista backups locais criptografados (AES-256-GCM) da memória pessoal.",
  risk: "low",
  phrases: [
    "fazer backup da memoria",
    "backup da memoria",
    "backup criptografado",
    "exportar memoria",
    "listar backups",
    "meus backups",
  ],
  async execute(args, ctx) {
    const raw = normalize(ctx.rawTranscript || args.mode || "");
    const backupDir = path.join(ctx.rootDir || process.cwd(), "data", "backups");

    if (raw.includes("listar") || raw.includes("meus backups") || args.mode === "list") {
      const files = listMemoryBackups(backupDir);
      if (!files.length) {
        return { status: "ok", reply: "Ainda não há backups criptografados salvos em data/backups.", backups: [] };
      }
      const names = files.slice(0, 5).map((f) => f.name).join(", ");
      return {
        status: "ok",
        reply: `Encontrei ${files.length} backup(s) criptografado(s): ${names}.`,
        backups: files,
      };
    }

    const passphrase = args.passphrase || ctx.db?._backupKey || process.env.ASSISTANT_DB_KEY || "";
    if (!passphrase || String(passphrase).length < 8) {
      return {
        status: "error",
        reply: "Chave de criptografia indisponível para gerar o backup da memória.",
      };
    }

    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    const outPath = args.outputPath || path.join(backupDir, `memory-backup-${stamp}.onixbak`);
    const result = exportEncryptedMemoryBackup({ db: ctx.db, outputPath: outPath, passphrase });
    return {
      status: "ok",
      reply: `Backup criptografado criado com ${result.itemCounts.personalMemories} memória(s) em ${path.basename(result.outputPath)}.`,
      backupPath: result.outputPath,
      itemCounts: result.itemCounts,
    };
  },
};
