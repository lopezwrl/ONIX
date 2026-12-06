import { execFile } from "node:child_process";

export default {
  name: "open_app",
  description: "Abre um aplicativo instalado no PC (ex.: TeamViewer, WhatsApp, Bloco de Notas, Calculadora).",
  phrases: [
    "abrir bloco de notas",
    "abra bloco de notas",
    "abre bloco de notas",
    "abrir notepad",
    "abrir calculadora",
    "abra a calculadora",
    "abre calculadora",
    "abrir explorador",
    "abra o explorador",
    "abre explorador",
    "abrir whatsapp",
    "abra o whatsapp",
    "abre o whatsapp",
    "abrir teamviewer",
    "abra o teamviewer",
    "abre o teamviewer",
    "abrir aplicativo",
    "abre o aplicativo",
  ],
  risk: "low",
  parametersSchema: {
    type: "object",
    additionalProperties: false,
    properties: {
      app: { type: "string", minLength: 1, maxLength: 80 },
    },
  },
  async execute(args, ctx) {
    const allowlist = ctx.config?.security?.allowlisted_apps || {};
    const installed = ctx.systemProfile?.installedApps || {};
    const norm = (ctx.transcript || "").toLowerCase();

    let query = args?.app ? String(args.app).toLowerCase().trim() : "";
    if (!query) {
      query = norm
        .replace(/^(abrir|abra|abre|executar|executa|iniciar|inicia)\s+(o|a|os|as|aplicativo|programa)?\s*/i, "")
        .replace(/^(o|a|os|as)\s+/i, "")
        .trim();
    }

    // Never launch raw shells via open_app (open_terminal handles shells with medium risk)
    if (query === "cmd" || query === "terminal" || query === "powershell") {
      return { status: "denied", reply: "Use o comando abrir terminal para abrir o console." };
    }

    // 1. Check static config allowlist
    let target = allowlist[query];
    let matchedName = query;

    // 2. Check scanned installed Windows apps (exact or partial match on Start Menu / Store apps)
    if (!target && query) {
      if (installed[query]) {
        target = installed[query];
      } else {
        const candidates = Object.keys(installed).filter(
          (k) => k === query || k.startsWith(`${query} `) || k.includes(query)
        );
        candidates.sort((a, b) => a.length - b.length);
        if (candidates.length > 0) {
          matchedName = candidates[0];
          target = installed[matchedName];
        }
      }
    }

    if (!target && query === "whatsapp") {
      if (ctx.dryRun) {
        return { status: "ok", reply: "Abriria WhatsApp via protocolo whatsapp:." };
      }
      execFile(
        "powershell.exe",
        ["-NoProfile", "-WindowStyle", "Hidden", "-Command", "Start-Process 'whatsapp:'"],
        { shell: false, windowsHide: true }
      );
      return { status: "ok", reply: "Abrindo WhatsApp." };
    }

    if (!target || target === "cmd.exe" || target === "powershell.exe") {
      return { status: "error", reply: `Não encontrei o aplicativo ${query || "pedido"} instalado no PC.` };
    }

    if (ctx.dryRun) {
      return { status: "ok", reply: `Abriria ${matchedName} (${target}).` };
    }

    if (target.startsWith("shell:AppsFolder\\") || target.endsWith(".lnk")) {
      execFile("explorer.exe", [target], { shell: false }, () => {});
    } else {
      execFile(target, [], { shell: false, windowsHide: false }, () => {});
    }
    return { status: "ok", reply: `Abrindo ${matchedName}.` };
  },
};
