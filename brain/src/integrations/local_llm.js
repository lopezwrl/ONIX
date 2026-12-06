import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { validateStructuredAction } from "../schema.js";

const execFileAsync = promisify(execFile);

/**
 * Optional on-demand local tiny LLM via llama.cpp (100% offline).
 * Guarded by RAM availability so a 4 GB machine stays within the ~800 MB budget.
 */
export async function interpretWithLocalLLM({
  transcript,
  config,
  rootDir,
  pluginRegistry,
}) {
  const cfg = config?.integrations?.local_llm || {};
  if (!cfg.enabled) {
    return { status: "disabled", reply: "LLM local opcional desativado." };
  }

  const freeMb = os.freemem() / (1024 * 1024);
  if (freeMb < 450) {
    return {
      status: "denied",
      reply: `Memória livre baixa (${freeMb.toFixed(0)} MB) para executar LLM local com segurança.`,
    };
  }

  const binPath = path.resolve(rootDir, cfg.binary_path || "models/llm/llama-cli.exe");
  const modelPath = path.resolve(rootDir, cfg.model_path || "models/llm/tiny-1b-q4.gguf");
  if (!fs.existsSync(binPath) || !fs.existsSync(modelPath)) {
    return { status: "error", reply: "Binário llama-cli ou modelo GGUF não encontrado em models/llm." };
  }

  const plugins = Array.from(pluginRegistry.values()).map((p) => p.name);
  const prompt = `Plugins: ${plugins.join(", ")}. Responda só JSON {"pluginName":"...","args":{},"reply":"..."} para: ${transcript}`;

  try {
    const { stdout } = await execFileAsync(
      binPath,
      ["-m", modelPath, "-p", prompt, "-n", "128", "--temp", "0.1", "--no-display-prompt"],
      { shell: false, timeout: (cfg.timeout_sec || 25) * 1000 }
    );
    const match = stdout.match(/\{[\s\S]*\}/);
    if (!match) return { status: "error", reply: "LLM local não retornou JSON válido." };
    const parsed = JSON.parse(match[0]);
    const check = validateStructuredAction(parsed, pluginRegistry);
    if (!check.valid) {
      return { status: "denied", reply: `Ação do LLM local bloqueada: ${check.reason}` };
    }
    return { status: "ok", action: check.action, plugin: check.plugin };
  } catch (err) {
    return { status: "error", reply: `Erro no LLM local: ${err.message}` };
  }
}
