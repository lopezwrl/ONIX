import { execFile } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { execFileSafe, getExecFile, getPlatform } from "../src/os_helpers.js";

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

    const platform = getPlatform(ctx);
    if (platform === "darwin") {
      const res = await execFileSafe("open", [target], {}, getExecFile(ctx));
      if (!res.ok) {
        return {
          status: "error",
          reply: res.missing ? "Ferramenta 'open' não encontrada no macOS." : `Não consegui abrir a pasta ${path.basename(target)}.`,
        };
      }
      return { status: "ok", reply: `Abrindo pasta ${path.basename(target)}.` };
    }
    if (platform === "linux") {
      const res = await execFileSafe("xdg-open", [target], {}, getExecFile(ctx));
      if (!res.ok) {
        return {
          status: "error",
          reply: res.missing
            ? "Instale 'xdg-utils' (xdg-open) para abrir pastas no Linux."
            : `Não consegui abrir a pasta ${path.basename(target)}.`,
        };
      }
      return { status: "ok", reply: `Abrindo pasta ${path.basename(target)}.` };
    }
    if (platform !== "win32") {
      return { status: "error", reply: `Sistema operacional não suportado: ${platform}.` };
    }

    execFile("explorer.exe", [target], { shell: false }, () => {});
    return { status: "ok", reply: `Abrindo pasta ${path.basename(target)}.` };
  },
};
