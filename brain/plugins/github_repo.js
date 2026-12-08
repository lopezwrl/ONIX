import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export default {
  name: "github_repo",
  description: "Cria e publica repositório no GitHub via gh CLI com confirmação obrigatória.",
  phrases: ["criar repositorio no github", "publicar repositorio no github", "novo repositorio github"],
  risk: "medium",
  parametersSchema: {
    type: "object",
    additionalProperties: false,
    required: ["name"],
    properties: {
      name: { type: "string", minLength: 1, maxLength: 100 },
      visibility: { type: "string", enum: ["public", "private"] },
      projectDir: { type: "string", maxLength: 240 },
    },
  },
  confirmationMessage(args) {
    const name = String(args?.name || "").trim() || "(sem nome)";
    const vis = args?.visibility === "public" ? "público" : "privado";
    const dir = String(args?.projectDir || "pasta atual").trim();
    return `Confirma criar e publicar o repositório '${name}' (${vis}) com os arquivos de ${dir}? Diga sim ou não.`;
  },
  async execute(args, ctx) {
    const repoName = String(args?.name || "").trim().replace(/[^a-zA-Z0-9._-]/g, "-");
    if (!repoName) {
      return { status: "error", reply: "Informe o nome do repositório para criar no GitHub." };
    }
    const visibility = args?.visibility === "public" ? "public" : "private";
    const targetDir = path.resolve(String(args?.projectDir || ctx.rootDir || process.cwd()));
    if (!fs.existsSync(targetDir)) {
      return { status: "error", reply: `Pasta do projeto não encontrada: ${targetDir}.` };
    }

    if (ctx.dryRun) {
      return {
        status: "ok",
        reply: `Criaria repositório ${repoName} (${visibility}) via gh CLI em ${targetDir}.`,
      };
    }

    try {
      const ghArgs = ["repo", "create", repoName, `--${visibility}`, "--source", targetDir, "--push"];
      const { stdout } = await execFileAsync("gh", ghArgs, {
        cwd: targetDir,
        shell: false,
        windowsHide: true,
        timeout: 25000,
      });
      return {
        status: "ok",
        reply: `Repositório ${repoName} (${visibility}) criado e publicado no GitHub.`,
        output: String(stdout || "").trim(),
      };
    } catch (err) {
      return {
        status: "error",
        reply: `Não consegui criar o repositório via gh CLI: ${err?.message || "verifique se o gh está instalado e autenticado"}`,
      };
    }
  },
};
