/**
 * Local Project & Code Analyst plugin:
 * Inspects local projects (stack, git status, recent commits, code hygiene hints)
 * strictly read-only, ignoring .env/secrets, and ready to run in foreground or background.
 */

import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

function normalize(t) {
  return String(t || "")
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "");
}

async function runGit(projectDir, gitArgs) {
  try {
    const { stdout } = await execFileAsync("git", ["-C", projectDir, ...gitArgs], {
      shell: false,
      timeout: 3500,
      windowsHide: true,
    });
    return String(stdout || "").trim();
  } catch {
    return "";
  }
}

function detectStack(projectDir) {
  const stack = [];
  const pkgPath = path.join(projectDir, "package.json");
  if (fs.existsSync(pkgPath)) {
    try {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
      const depCount = Object.keys(pkg.dependencies || {}).length;
      const scripts = Object.keys(pkg.scripts || {});
      stack.push(`Node.js (${depCount} deps${scripts.length ? `, scripts: ${scripts.slice(0, 4).join("/")}` : ""})`);
    } catch {
      stack.push("Node.js");
    }
  }
  if (fs.existsSync(path.join(projectDir, "pyproject.toml")) || fs.existsSync(path.join(projectDir, "requirements.txt"))) {
    stack.push("Python");
  }
  if (fs.existsSync(path.join(projectDir, "brain", "package.json"))) {
    stack.push("Node.js (brain/)");
  }
  if (fs.existsSync(path.join(projectDir, "Dockerfile")) || fs.existsSync(path.join(projectDir, "docker-compose.yml"))) {
    stack.push("Docker");
  }
  return stack.length ? [...new Set(stack)] : ["Projeto local"];
}

function resolveTargetProject(rawTranscript, args, ctx) {
  if (args?.projectPath && fs.existsSync(args.projectPath)) {
    return { name: path.basename(args.projectPath), path: path.resolve(args.projectPath) };
  }
  const projects = Array.isArray(ctx.systemProfile?.localProjects) ? ctx.systemProfile.localProjects : [];
  const norm = normalize(rawTranscript || args?.projectName || "");

  for (const proj of projects) {
    const pNorm = normalize(proj.name);
    if (pNorm && norm.includes(pNorm)) {
      return proj;
    }
  }
  if (ctx.rootDir && fs.existsSync(ctx.rootDir)) {
    return { name: path.basename(ctx.rootDir), path: path.resolve(ctx.rootDir) };
  }
  return projects[0] || null;
}

export default {
  name: "project_analyst",
  description: "Analisa stack, git status, últimos commits e sugere próximos passos técnicos em projetos locais.",
  risk: "low",
  parametersSchema: {
    type: "object",
    additionalProperties: false,
    properties: {
      projectName: { type: "string" },
      projectPath: { type: "string" },
    },
  },
  phrases: [
    "analisa meus projetos",
    "analisar meus projetos",
    "analisa o projeto",
    "analisar projeto",
    "analise o projeto",
    "status do projeto",
    "revisar codigo do projeto",
    "revisa o codigo",
    "o que mudou no projeto",
  ],
  async execute(args, ctx) {
    const raw = String(ctx.rawTranscript || ctx.transcript || "");
    const norm = normalize(raw);

    if (norm.includes("meus projetos") && !args?.projectPath && !args?.projectName) {
      const projects = Array.isArray(ctx.systemProfile?.localProjects) ? ctx.systemProfile.localProjects : [];
      if (!projects.length) {
        return {
          status: "ok",
          projects: [],
          reply: "Ainda não encontrei projetos locais indexados. Você pode me dizer o nome de um projeto para analisar.",
        };
      }
      const names = projects.slice(0, 10).map((p) => p.name).join(", ");
      return {
        status: "ok",
        projects,
        reply: `Encontrei ${projects.length} projeto(s) local(is) neste computador: ${names}. Diga "analisar projeto <nome>" para ver status técnico e sugestões.`,
      };
    }

    const target = resolveTargetProject(raw, args, ctx);
    if (!target || !fs.existsSync(target.path)) {
      return {
        status: "ok",
        reply: "Não encontrei o projeto informado neste computador.",
      };
    }

    const stack = detectStack(target.path);
    const gitStatus = await runGit(target.path, ["status", "--short"]);
    const gitLog = await runGit(target.path, ["log", "-n", "3", "--oneline"]);

    const changedLines = gitStatus
      ? gitStatus
          .split(/\r?\n/)
          .map((l) => l.trim())
          .filter((l) => l && !l.toLowerCase().includes(".env"))
      : [];
    const recentCommits = gitLog ? gitLog.split(/\r?\n/).filter(Boolean) : [];

    const suggestions = [];
    if (changedLines.length > 0) {
      suggestions.push(`há ${changedLines.length} arquivo(s) com alterações pendentes — vale rodar os testes antes de commitar`);
    } else if (recentCommits.length > 0) {
      suggestions.push("repositório limpo e sincronizado para começar uma nova tarefa");
    }

    const parts = [
      `Análise do projeto "${target.name}" (${stack.join(", ")}):`,
      changedLines.length
        ? `${changedLines.length} arquivo(s) alterado(s) (${changedLines.slice(0, 4).join(", ")}).`
        : "nenhuma alteração pendente no Git.",
    ];
    if (recentCommits.length) {
      parts.push(`Último commit: ${recentCommits[0]}.`);
    }
    if (suggestions.length) {
      parts.push(`Sugestão: ${suggestions[0]}.`);
    }

    return {
      status: "ok",
      project: target.name,
      stack,
      changedCount: changedLines.length,
      recentCommits,
      reply: parts.join(" "),
    };
  },
};
