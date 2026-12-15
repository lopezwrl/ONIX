import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { getPlatform, isProtectedTarget } from "../src/os_helpers.js";

const execFileAsync = promisify(execFile);

const WIN_PROCESS_ALIASES = {
  word: "WINWORD",
  "microsoft word": "WINWORD",
  excel: "EXCEL",
  "microsoft excel": "EXCEL",
  powerpoint: "POWERPNT",
  "power point": "POWERPNT",
  "microsoft powerpoint": "POWERPNT",
  brave: "brave",
  brav: "brave",
  "navegador brave": "brave",
  chrome: "chrome",
  "google chrome": "chrome",
  edge: "msedge",
  "microsoft edge": "msedge",
  "bloco de notas": "notepad",
  notepad: "notepad",
  calculadora: "CalculatorApp",
  whatsapp: "WhatsApp",
  spotify: "Spotify",
  discord: "Discord",
};

export default {
  name: "close_app",
  description: "Fecha um aplicativo específico de forma segura (ex.: Word, Excel, PowerPoint, Brave, Bloco de Notas).",
  phrases: [
    "fechar word",
    "fecha o word",
    "fechar excel",
    "fecha o excel",
    "fechar powerpoint",
    "fecha o powerpoint",
    "fechar brave",
    "fecha o brave",
    "fechar bloco de notas",
    "fechar aplicativo",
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
    const norm = (ctx.transcript || "").toLowerCase();
    let query = args?.app ? String(args.app).toLowerCase().trim() : "";
    if (!query) {
      query = norm
        .replace(/^(fechar|fecha|feche|encerrar|encerra)\s+(o|a|os|as|aplicativo|programa)?\s*/i, "")
        .replace(/^(o|a|os|as)\s+/i, "")
        .trim();
    }
    if (!query) {
      return { status: "error", reply: "Diga qual aplicativo você quer fechar." };
    }
    if (isProtectedTarget(query)) {
      return { status: "denied", reply: "Não posso fechar o próprio Ônix ou o sistema principal." };
    }

    const platform = getPlatform(ctx);
    if (platform !== "win32") {
      return { status: "error", reply: "Fechar aplicativo por nome está disponível no Windows." };
    }

    const procName = (WIN_PROCESS_ALIASES[query] || query).replace(/[^a-z0-9_.-]/gi, "");
    if (!procName || isProtectedTarget(procName)) {
      return { status: "denied", reply: "Não posso fechar esse processo por segurança." };
    }

    if (ctx.dryRun) {
      return { status: "ok", reply: `Fecharia o aplicativo ${query} (${procName}).` };
    }

    const execFn = ctx.execFileFn || execFileAsync;
    try {
      const psScript =
        `$procs = Get-Process -Name '${procName}' -ErrorAction SilentlyContinue; ` +
        `if (-not $procs) { Write-Output 'NOT_RUNNING'; exit 0 }; ` +
        `$procs | ForEach-Object { $_.CloseMainWindow() | Out-Null }; ` +
        `Write-Output 'CLOSED'`;
      const { stdout } = await execFn(
        "powershell.exe",
        ["-NoProfile", "-WindowStyle", "Hidden", "-Command", psScript],
        { shell: false, timeout: 5000, windowsHide: true }
      );
      if (String(stdout || "").includes("NOT_RUNNING")) {
        return { status: "ok", reply: `O ${query} não está aberto no momento.` };
      }
      return { status: "ok", reply: `Fechei o ${query} com segurança.` };
    } catch {
      return { status: "error", reply: `Não consegui fechar o ${query} agora.` };
    }
  },
};
