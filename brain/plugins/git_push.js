import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export default {
  name: "git_push",
  description: "Faz commit e push para o GitHub no projeto permitido (risco alto).",
  phrases: ["mandar pro github", "enviar para o github", "fazer commit e push"],
  risk: "high",
  parametersSchema: {
    type: "object",
    additionalProperties: false,
    properties: {
      message: { type: "string", minLength: 3, maxLength: 140 },
      projectDir: { type: "string", maxLength: 260 },
    },
  },
  async execute(args, ctx) {
    const targetDir = args?.projectDir || ctx.rootDir;
    if (!ctx.security.isProjectDirAllowed(targetDir, ctx.rootDir)) {
      return { status: "denied", reply: "Pasta do projeto fora da allowlist de segurança." };
    }
    const commitMsg = String(args?.message || "chore: atualizacao via assistente de voz").replace(/[\r\n]/g, " ");
    if (ctx.dryRun) {
      return { status: "ok", reply: `Faria commit e push em ${targetDir} (${commitMsg}).` };
    }
    try {
      const { stdout: statusOut } = await execFileAsync("git", ["status", "--porcelain"], {
        cwd: targetDir,
        shell: false,
      });
      if (!statusOut.trim()) {
        return { status: "ok", reply: "Nenhuma alteração pendente para enviar ao GitHub." };
      }
      await execFileAsync("git", ["add", "-A"], { cwd: targetDir, shell: false });
      await execFileAsync("git", ["commit", "-m", commitMsg], { cwd: targetDir, shell: false });
      await execFileAsync("git", ["push"], { cwd: targetDir, shell: false, timeout: 30000 });
      return { status: "ok", reply: "Alterações enviadas para o GitHub com sucesso." };
    } catch (err) {
      return { status: "error", reply: `Erro no Git: ${err.message}` };
    }
  },
};
