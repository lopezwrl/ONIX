import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export default {
  name: "dictate",
  description: "Digita ou cola um texto falado na janela ativa atual (risco médio).",
  phrases: ["digite", "escreva", "digitar mensagem", "escrever texto"],
  risk: "medium",
  parametersSchema: {
    type: "object",
    additionalProperties: false,
    properties: {
      text: { type: "string", minLength: 1, maxLength: 600 },
    },
  },
  async execute(args, ctx) {
    const content =
      String(args?.text || "").trim() ||
      String(ctx.rawTranscript || "")
        .replace(/^(onix|computador|assistente)?\s*(digite|escreva|digitar mensagem|escrever texto)\s*/i, "")
        .trim();

    if (!content) {
      return { status: "error", reply: "Não ouvi o texto para digitar." };
    }
    if (ctx.dryRun) {
      return { status: "ok", reply: `Digitaria: ${content}` };
    }

    // Safely pass text via environment variable to Set-Clipboard (no shell interpolation!)
    await execFileAsync(
      "powershell.exe",
      [
        "-NoProfile",
        "-WindowStyle",
        "Hidden",
        "-Command",
        "Set-Clipboard -Value $env:ONIX_DICTATE_TEXT; $w=New-Object -ComObject WScript.Shell; $w.SendKeys('^v')",
      ],
      {
        shell: false,
        windowsHide: true,
        env: { ...process.env, ONIX_DICTATE_TEXT: content },
      }
    );
    return { status: "ok", reply: "Texto digitado." };
  },
};
