import fs from "node:fs";
import path from "node:path";
import os from "node:os";

export default {
  name: "project_create",
  description: "Cria uma nova pasta ou estrutura inicial de projeto no computador.",
  phrases: ["criar projeto", "nova pasta de projeto", "criar pasta de projeto"],
  risk: "low",
  parametersSchema: {
    type: "object",
    additionalProperties: false,
    required: ["name"],
    properties: {
      name: { type: "string", minLength: 1, maxLength: 80 },
      baseDir: { type: "string", maxLength: 200 },
    },
  },
  async execute(args, ctx) {
    const rawName = String(args?.name || "").trim().replace(/[<>:"/\\|?*]+/g, "-");
    if (!rawName) {
      return { status: "error", reply: "Qual nome você quer dar ao projeto?" };
    }
    const defaultBase = path.join(os.homedir(), "OneDrive", "Desktop", "Projetos-GitHub");
    const baseDir = String(args?.baseDir || ctx.config?.security?.projectsDir || defaultBase);
    const targetDir = path.resolve(baseDir, rawName);
    if (!targetDir.startsWith(path.resolve(baseDir))) {
      return { status: "denied", reply: "Caminho de projeto fora da pasta permitida." };
    }
    if (ctx.dryRun) {
      return { status: "ok", reply: `Criaria projeto em ${targetDir}.`, path: targetDir };
    }
    fs.mkdirSync(targetDir, { recursive: true });
    const readmePath = path.join(targetDir, "README.md");
    if (!fs.existsSync(readmePath)) {
      fs.writeFileSync(readmePath, `# ${rawName}\n`, "utf8");
    }
    return { status: "ok", reply: `Projeto ${rawName} criado em ${targetDir}.`, path: targetDir };
  },
};
