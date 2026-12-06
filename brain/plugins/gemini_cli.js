import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export default {
  name: "gemini_cli",
  description: "Delega tarefa de código em projeto permitido para o Gemini CLI.",
  phrases: ["alterar projeto", "rodar gemini no projeto", "editar codigo do projeto"],
  risk: "medium",
  parametersSchema: {
    type: "object",
    additionalProperties: false,
    properties: {
      prompt: { type: "string", minLength: 3, maxLength: 400 },
      projectDir: { type: "string", maxLength: 260 },
    },
  },
  async execute(args, ctx) {
    if (ctx.config?.integrations?.gemini_cli?.enabled === false) {
      return { status: "disabled", reply: "Gemini CLI está desativado nas configurações." };
    }
    const targetDir = args?.projectDir || ctx.rootDir;
    if (!ctx.security.isProjectDirAllowed(targetDir, ctx.rootDir)) {
      return { status: "denied", reply: "Pasta do projeto fora da allowlist de segurança." };
    }
    const taskPrompt = String(args?.prompt || ctx.rawTranscript || "").trim();
    if (!taskPrompt) {
      return { status: "error", reply: "Nenhuma instrução informada para o Gemini CLI." };
    }

    if (ctx.dryRun) {
      return { status: "ok", reply: `Executaria Gemini CLI em ${targetDir}.` };
    }

    const bin = ctx.config?.integrations?.gemini_cli?.binary || "gemini";
    try {
      const { stdout } = await execFileAsync(bin, ["-p", taskPrompt], {
        cwd: targetDir,
        shell: false,
        timeout: 60000,
      });
      const summary = stdout.trim().slice(0, 220) || "Tarefa concluída pelo Gemini CLI.";
      return { status: "ok", reply: summary };
    } catch (err) {
      return { status: "error", reply: `Falha ao executar Gemini CLI: ${err.message}` };
    }
  },
};
