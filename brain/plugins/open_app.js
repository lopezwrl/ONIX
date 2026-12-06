import { execFile } from "node:child_process";

export default {
  name: "open_app",
  description: "Abre um aplicativo da allowlist local.",
  phrases: [
    "abrir bloco de notas",
    "abre bloco de notas",
    "abrir notepad",
    "abrir calculadora",
    "abre calculadora",
    "abrir explorador",
    "abre explorador",
  ],
  risk: "low",
  parametersSchema: {
    type: "object",
    additionalProperties: false,
    properties: {
      app: { type: "string", minLength: 1, maxLength: 64 },
    },
  },
  async execute(args, ctx) {
    const allowlist = ctx.config?.security?.allowlisted_apps || {};
    const norm = (ctx.matchedPhrase || ctx.transcript || "").toLowerCase();
    let appKey = args?.app ? String(args.app).toLowerCase() : "";

    if (!appKey) {
      for (const key of Object.keys(allowlist)) {
        if (norm.includes(key)) {
          appKey = key;
          break;
        }
      }
    }

    const executable = allowlist[appKey];
    if (!executable || executable === "cmd.exe" || executable === "powershell.exe") {
      return { status: "denied", reply: "Aplicativo não permitido na allowlist." };
    }

    if (ctx.dryRun) {
      return { status: "ok", reply: `Abriria ${appKey} (${executable}).` };
    }

    execFile(executable, [], { shell: false, windowsHide: false }, () => {});
    return { status: "ok", reply: `Abrindo ${appKey}.` };
  },
};
