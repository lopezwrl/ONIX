import { execFileSafe, getExecFile, getPlatform } from "../src/os_helpers.js";

export default {
  name: "quick_tools",
  description: "Ações rápidas de produtividade: bloquear tela, captura de tela (print) e leitura da área de transferência.",
  phrases: [
    "bloquear tela",
    "bloquear computador",
    "trancar tela",
    "tirar print",
    "print da tela",
    "capturar tela",
    "ler area de transferencia",
    "o que eu copiei",
  ],
  risk: "low",
  parametersSchema: {
    type: "object",
    additionalProperties: false,
    properties: {
      action: { type: "string", enum: ["lock_screen", "screenshot", "read_clipboard"] },
    },
  },
  async execute(args, ctx) {
    const norm = (ctx.transcript || "").toLowerCase();
    let action = args?.action;
    if (!action) {
      if (norm.includes("print") || norm.includes("capturar")) action = "screenshot";
      else if (norm.includes("transferencia") || norm.includes("copiei")) action = "read_clipboard";
      else action = "lock_screen";
    }

    if (ctx.dryRun) {
      return { status: "ok", reply: `Ação rápida simulada: ${action}.` };
    }

    const platform = getPlatform(ctx);
    const execFn = getExecFile(ctx);

    if (platform !== "win32") {
      return { status: "error", reply: "Ação rápida suportada apenas no Windows nesta versão." };
    }

    if (action === "lock_screen") {
      execFn("rundll32.exe", ["user32.dll,LockWorkStation"], { shell: false, windowsHide: true }, () => {});
      return { status: "ok", reply: "Bloqueando a tela agora." };
    }

    if (action === "screenshot") {
      execFn("explorer.exe", ["ms-screenclip:"], { shell: false, windowsHide: true }, () => {});
      return { status: "ok", reply: "Abrindo captura de tela." };
    }

    const clipRes = await execFileSafe(
      "powershell.exe",
      ["-NoProfile", "-Command", "Get-Clipboard -Raw"],
      { timeout: 3000, windowsHide: true },
      execFn
    );
    if (!clipRes.ok || !clipRes.stdout) {
      return { status: "ok", reply: "Sua área de transferência está vazia." };
    }
    const snippet = clipRes.stdout.replace(/\s+/g, " ").trim().slice(0, 220);
    return { status: "ok", reply: `Você copiou: ${snippet}.` };
  },
};
