import { execFile } from "node:child_process";

export default {
  name: "open_email",
  description: "Abre o aplicativo/cliente padrão de e-mail do sistema.",
  phrases: [
    "abrir email",
    "abre email",
    "abrir e-mail",
    "abre e-mail",
    "abre o email",
    "abrir o email",
    "abre o e-mail",
    "abrir o e-mail",
  ],
  risk: "low",
  parametersSchema: {
    type: "object",
    additionalProperties: false,
    properties: {},
  },
  async execute(_args, ctx) {
    if (ctx.dryRun) {
      return { status: "ok", reply: "Abriria o cliente de e-mail padrão." };
    }
    execFile(
      "powershell.exe",
      ["-NoProfile", "-WindowStyle", "Hidden", "-Command", "Start-Process 'mailto:'"],
      { shell: false, windowsHide: true }
    );
    return { status: "ok", reply: "Abrindo seu aplicativo de e-mail." };
  },
};
