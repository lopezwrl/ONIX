/**
 * ONIX Self-Diagnostics plugin:
 * Inspects ONIX's own logs, SQLCipher recent failed actions, local voice models,
 * loaded plugins, background jobs, and config health — redacting any secrets —
 * so the developer can pinpoint the exact root cause of any issue immediately.
 */

import fs from "node:fs";
import path from "node:path";

const SECRET_PATTERNS = [
  /AIza[0-9A-Za-z\-_]{15,}/g,
  /AQ\.[0-9A-Za-z\-_]{15,}/g,
  /Bearer\s+[0-9A-Za-z\-._~+/]+=*/gi,
  /(api[_-]?key|token|password|passwd|secret)\s*[:=]\s*["']?[^\s"',;]+/gi,
];

export function redactDiagnosticText(text) {
  let out = String(text || "");
  for (const re of SECRET_PATTERNS) {
    out = out.replace(re, "[REDACTED]");
  }
  return out;
}

export function extractRecentLogErrors(rootDir, maxErrors = 5) {
  const candidates = [
    path.join(rootDir, "logs", "onix.log"),
    path.join(rootDir, "logs", "doctor.log"),
    path.join(rootDir, "logs", "actions_audit.jsonl"),
  ];
  const errors = [];

  for (const filePath of candidates) {
    if (!fs.existsSync(filePath)) continue;
    let raw = "";
    try {
      const stat = fs.statSync(filePath);
      const readSize = Math.min(stat.size, 64 * 1024);
      const fd = fs.openSync(filePath, "r");
      const buf = Buffer.alloc(readSize);
      fs.readSync(fd, buf, 0, readSize, Math.max(0, stat.size - readSize));
      fs.closeSync(fd);
      raw = buf.toString("utf8");
    } catch {
      continue;
    }

    const lines = raw.split(/\r?\n/).filter(Boolean).reverse();
    const base = path.basename(filePath);
    for (const line of lines) {
      if (errors.length >= maxErrors) break;
      if (base.endsWith(".jsonl")) {
        try {
          const obj = JSON.parse(line);
          if (obj.status === "error" || obj.status === "blocked" || obj.status === "failed") {
            errors.push({
              source: base,
              detail: redactDiagnosticText(
                `${obj.action || "ação"} [${obj.status}]: ${obj.reason || obj.error || "sem detalhe"}`
              ).slice(0, 180),
            });
          }
        } catch {
          // ignore malformed line
        }
      } else if (/\b(ERROR|CRITICAL|Traceback|Exception|FALHA|ERRO)\b/i.test(line)) {
        errors.push({
          source: base,
          detail: redactDiagnosticText(line.trim()).slice(0, 180),
        });
      }
    }
  }
  return errors.slice(0, maxErrors);
}

export function checkLocalModels(rootDir, config = {}) {
  const checks = {
    vosk: path.resolve(rootDir, config?.stt?.vosk_model_path || "models/vosk-model-small-pt-0.3"),
    piper: path.resolve(rootDir, config?.tts?.piper_model_path || "models/piper/pt_BR-faber-medium.onnx"),
    voiceprint: path.resolve(
      rootDir,
      config?.voiceprint?.onnx_model_path || "models/voiceprint/3dspeaker_speech_eres2net_base_sv_zh-cn_3dspeaker_16k.onnx"
    ),
    whisper: path.resolve(rootDir, config?.stt?.whisper_dir || "models/whisper"),
  };
  const present = [];
  const missing = [];
  for (const [name, fullPath] of Object.entries(checks)) {
    if (fs.existsSync(fullPath)) present.push(name);
    else missing.push(name);
  }
  return { present, missing };
}

export default {
  name: "self_diagnostics",
  description: "Faz autodiagnóstico interno do Ônix (logs de erro, ações falhas no banco, modelos de voz, chave Gemini e plugins).",
  risk: "low",
  phrases: [
    "se auto diagnostica",
    "auto diagnostico",
    "autodiagnostico",
    "diagnostico do onix",
    "qual foi o ultimo erro",
    "ver seus erros",
    "verificar erros do onix",
    "por que nao funcionou",
    "o que deu errado",
  ],
  async execute(_args, ctx) {
    const rootDir = ctx.rootDir || process.cwd();
    const models = checkLocalModels(rootDir, ctx.config);
    const logErrors = extractRecentLogErrors(rootDir, 5);

    const recentActions =
      typeof ctx.db?.listActionJournal === "function" ? ctx.db.listActionJournal(15) : [];
    const failedActions = recentActions
      .filter((a) => a.status === "error" || a.status === "denied" || a.status === "blocked")
      .slice(0, 3)
      .map((a) => `${a.action_name} [${a.status}]: ${redactDiagnosticText(a.summary || "").slice(0, 100)}`);

    const bgJobs = typeof ctx.backgroundTasks?.list === "function" ? ctx.backgroundTasks.list(5) : [];
    const failedBg = bgJobs.filter((j) => j.status === "failed");

    const hasGeminiKey = Boolean(process.env.GEMINI_API_KEY);
    const offlineOnly = Boolean(ctx.config?.privacy?.offline_only);
    const pluginCount = ctx.pluginRegistry?.size ?? ctx.pluginRegistry?.plugins?.size ?? 0;

    const issues = [];
    if (!hasGeminiKey) issues.push("GEMINI_API_KEY ausente no ambiente/.env");
    if (offlineOnly) issues.push("modo offline está ativado (privacy.offline_only=true)");
    if (models.missing.length) {
      issues.push(`modelos ausentes (${models.missing.join(", ")}) — rode scripts/download_models.py`);
    }
    if (failedActions.length) {
      issues.push(`últimas ações com falha: ${failedActions.join(" | ")}`);
    }
    if (failedBg.length) {
      issues.push(`tarefas em segundo plano falhas: ${failedBg.map((j) => `#${j.id} ${j.error}`).join(" | ")}`);
    }
    if (logErrors.length) {
      issues.push(
        `últimos erros nos logs: ${logErrors
          .slice(0, 3)
          .map((e) => `[${e.source}] ${e.detail}`)
          .join(" | ")}`
      );
    }

    const summary = issues.length
      ? `Autodiagnóstico do Ônix (${pluginCount} plugins, modelos OK: ${models.present.join(", ") || "nenhum"}): encontrei ${issues.length} ponto(s) de atenção — ${issues.join(". ")}.`
      : `Autodiagnóstico do Ônix: tudo saudável! ${pluginCount} plugins carregados, chave Gemini configurada, modelos locais prontos (${models.present.join(", ")}) e nenhum erro recente nos logs ou no banco.`;

    return {
      status: "ok",
      healthy: issues.length === 0,
      hasGeminiKey,
      offlineOnly,
      pluginCount,
      models,
      failedActions,
      logErrors,
      reply: summary,
    };
  },
};
