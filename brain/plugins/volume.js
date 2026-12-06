import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export default {
  name: "volume",
  description: "Ajusta o volume do sistema (aumentar, diminuir ou mutar).",
  phrases: ["aumentar volume", "abaixar volume", "diminuir volume", "mutar som", "tirar o som"],
  risk: "low",
  parametersSchema: {
    type: "object",
    additionalProperties: false,
    properties: {
      action: { type: "string", enum: ["up", "down", "mute"] },
    },
  },
  async execute(args, ctx) {
    const norm = (ctx.transcript || "").toLowerCase();
    let action = args?.action;
    if (!action) {
      if (norm.includes("mutar") || norm.includes("tirar o som")) action = "mute";
      else if (norm.includes("abaixar") || norm.includes("diminuir")) action = "down";
      else action = "up";
    }

    if (ctx.dryRun) {
      return { status: "ok", reply: `Volume: ${action}.` };
    }

    const keyChar = action === "mute" ? "[char]173" : action === "down" ? "[char]174" : "[char]175";
    const repeat = action === "mute" ? 1 : 3;
    const ps = `$w=New-Object -ComObject WScript.Shell; 1..${repeat}|%{ $w.SendKeys(${keyChar}) }`;
    await execFileAsync("powershell.exe", ["-NoProfile", "-Command", ps], { shell: false });

    const labels = { up: "Volume aumentado.", down: "Volume diminuído.", mute: "Som alternado." };
    return { status: "ok", reply: labels[action] };
  },
};
