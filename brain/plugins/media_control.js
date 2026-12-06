import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export default {
  name: "media_control",
  description: "Controla reprodução de mídia no PC (pausar, continuar, próxima, anterior).",
  phrases: [
    "pausar musica",
    "pause a musica",
    "pausa a musica",
    "pausa",
    "pause",
    "continuar musica",
    "dar play",
    "proxima musica",
    "pular musica",
    "musica anterior",
  ],
  risk: "low",
  parametersSchema: {
    type: "object",
    additionalProperties: false,
    properties: {
      action: { type: "string", enum: ["play_pause", "next", "prev"] },
    },
  },
  async execute(args, ctx) {
    const norm = (ctx.transcript || "").toLowerCase();
    let action = args?.action;
    if (!action) {
      if (norm.includes("proxima") || norm.includes("pular")) action = "next";
      else if (norm.includes("anterior")) action = "prev";
      else action = "play_pause";
    }
    if (ctx.dryRun) {
      return { status: "ok", reply: `Mídia: ${action}.` };
    }
    const keyChar = action === "next" ? "[char]176" : action === "prev" ? "[char]177" : "[char]179";
    const ps = `$w=New-Object -ComObject WScript.Shell; $w.SendKeys(${keyChar})`;
    await execFileAsync("powershell.exe", ["-NoProfile", "-WindowStyle", "Hidden", "-Command", ps], {
      shell: false,
      windowsHide: true,
    });
    const labels = {
      play_pause: "Reprodução alternada.",
      next: "Pulando para a próxima música.",
      prev: "Voltando para a música anterior.",
    };
    return { status: "ok", reply: labels[action] };
  },
};
