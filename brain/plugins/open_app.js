import { execFile } from "node:child_process";
import os from "node:os";
import { execFileSafe, getExecFile, getPlatform } from "../src/os_helpers.js";

const DARWIN_ALIASES = {
  "bloco de notas": "TextEdit",
  notepad: "TextEdit",
  calculadora: "Calculator",
  explorador: "Finder",
  whatsapp: "WhatsApp",
};

const LINUX_ALIASES = {
  "bloco de notas": "gedit",
  notepad: "gedit",
  calculadora: "gnome-calculator",
  whatsapp: "whatsapp",
};

const WIN_APP_ALIASES = {
  word: "winword",
  "microsoft word": "winword",
  excel: "excel",
  "microsoft excel": "excel",
  powerpoint: "powerpnt",
  "power point": "powerpnt",
  "microsoft powerpoint": "powerpnt",
  brave: "brave",
  brav: "brave",
  "navegador brave": "brave",
  chrome: "chrome",
  "google chrome": "chrome",
  edge: "msedge",
  "microsoft edge": "msedge",
  vscode: "code",
  "vs code": "code",
  spotify: "spotify",
  discord: "discord",
};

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

    // 1. Check static config allowlist or Windows common app aliases
    let target = allowlist[query] || (getPlatform(ctx) === "win32" ? WIN_APP_ALIASES[query] : null);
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

    const platform = getPlatform(ctx);
    if (platform !== "win32") {
      const execFn = getExecFile(ctx);
      if (platform === "darwin") {
        const appTarget = target || DARWIN_ALIASES[query] || query;
        if (!appTarget) {
          return { status: "error", reply: "Não entendi qual aplicativo abrir." };
        }
        if (ctx.dryRun) {
          return { status: "ok", reply: `Abriria ${matchedName || appTarget} (${appTarget}).` };
        }
        const res = await execFileSafe("open", ["-a", appTarget], {}, execFn);
        if (!res.ok) {
          return {
            status: "error",
            reply: res.missing
              ? "Ferramenta 'open' não encontrada no macOS."
              : `Não consegui abrir ${matchedName || appTarget} no macOS.`,
          };
        }
        return { status: "ok", reply: `Abrindo ${matchedName || appTarget}.` };
      }

      if (platform === "linux") {
        if (!target && query === "explorador") {
          if (ctx.dryRun) {
            return { status: "ok", reply: "Abriria gerenciador de arquivos." };
          }
          const res = await execFileSafe("xdg-open", [os.homedir()], {}, execFn);
          if (!res.ok) {
            return {
              status: "error",
              reply: res.missing
                ? "Instale 'xdg-utils' (xdg-open) para abrir pastas no Linux."
                : "Não consegui abrir o gerenciador de arquivos no Linux.",
            };
          }
          return { status: "ok", reply: "Abrindo gerenciador de arquivos." };
        }
        const appTarget = target || LINUX_ALIASES[query] || query;
        if (!appTarget) {
          return { status: "error", reply: "Não entendi qual aplicativo abrir." };
        }
        if (ctx.dryRun) {
          return { status: "ok", reply: `Abriria ${matchedName || appTarget} (${appTarget}).` };
        }
        const res = await execFileSafe(appTarget, [], {}, execFn);
        if (!res.ok) {
          return {
            status: "error",
            reply: `Não encontrei ou não consegui abrir ${matchedName || appTarget} no Linux.`,
          };
        }
        return { status: "ok", reply: `Abrindo ${matchedName || appTarget}.` };
      }

      return { status: "error", reply: `Sistema operacional não suportado: ${platform}.` };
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
    } else if (/^[a-z0-9_.-]+$/i.test(target) && !target.includes("\\") && !target.includes("/") && !target.endsWith(".exe")) {
      const safeTarget = target.replace(/[^a-z0-9_.-]/gi, "");
      execFile(
        "powershell.exe",
        ["-NoProfile", "-WindowStyle", "Hidden", "-Command", `Start-Process '${safeTarget}'`],
        { shell: false, windowsHide: true },
        () => {}
      );
    } else {
      execFile(target, [], { shell: false, windowsHide: false }, () => {});
    }
    return { status: "ok", reply: `Abrindo ${matchedName}.` };
  },
};
