import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export function resolveDesktopDir() {
  const oneDriveDesktop = path.join(os.homedir(), "OneDrive", "Desktop");
  if (fs.existsSync(oneDriveDesktop)) return oneDriveDesktop;
  return path.join(os.homedir(), "Desktop");
}

export default {
  name: "desktop_file",
  description: "Cria um arquivo .txt na Área de Trabalho com o texto ou resumo gerado.",
  phrases: [
    "criar arquivo na area de trabalho",
    "arquivo txt na area de trabalho",
    "salvar na area de trabalho",
  ],
  risk: "low",
  parametersSchema: {
    type: "object",
    additionalProperties: false,
    required: ["content"],
    properties: {
      filename: { type: "string", minLength: 1, maxLength: 80 },
      content: { type: "string", minLength: 1, maxLength: 8000 },
    },
  },
  async execute(args, ctx) {
    const rawName = String(args?.filename || `onix_nota_${Date.now()}.txt`)
      .trim()
      .replace(/[<>:"/\\|?*]+/g, "-");
    const finalName = /\.(txt|md)$/i.test(rawName) ? rawName : `${rawName}.txt`;
    const content = String(args?.content || "").trim();
    if (!content) {
      return { status: "error", reply: "Faltou o conteúdo para escrever no arquivo." };
    }
    const desktopDir = String(ctx.desktopDir || resolveDesktopDir());
    const targetPath = path.join(desktopDir, finalName);

    if (ctx.dryRun) {
      return { status: "ok", reply: `Criaria o arquivo ${finalName} na Área de Trabalho.`, path: targetPath };
    }
    fs.mkdirSync(desktopDir, { recursive: true });
    fs.writeFileSync(targetPath, content + "\n", "utf8");
    return {
      status: "ok",
      reply: `Arquivo ${finalName} criado na sua Área de Trabalho.`,
      path: targetPath,
    };
  },
};
