import { execFile } from "node:child_process";
import os from "node:os";
import path from "node:path";

export default {
  name: "open_folder",
  description: "Abre uma pasta segura da allowlist (Documentos, Downloads, Área de Trabalho ou projeto).",
  phrases: ["abrir pasta documentos", "abrir pasta downloads", "abrir area de trabalho", "abrir pasta do projeto"],
  risk: "low",
  parametersSchema: {
    type: "object",
    additionalProperties: false,
    properties: {
      folder: { type: "string", enum: ["documents", "downloads", "desktop", "project"] },
    },
  },
  async execute(args, ctx) {
    const home = os.homedir();
    const norm = (ctx.transcript || "").toLowerCase();
    let target = ctx.rootDir;

    if (args?.folder === "documents" || norm.includes("documentos")) {
      target = path.join(home, "Documents");
    } else if (args?.folder === "downloads" || norm.includes("downloads")) {
      target = path.join(home, "Downloads");
    } else if (args?.folder === "desktop" || norm.includes("trabalho")) {
      target = path.join(home, "Desktop");
    }

    if (ctx.dryRun) {
      return { status: "ok", reply: `Abriria pasta ${target}.` };
    }
    execFile("explorer.exe", [target], { shell: false }, () => {});
    return { status: "ok", reply: `Abrindo pasta ${path.basename(target)}.` };
  },
};
