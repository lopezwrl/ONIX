import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { execFileSafe, getExecFile, getPlatform, tryExecChain } from "../src/os_helpers.js";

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

    const labels = { up: "Volume aumentado.", down: "Volume diminuído.", mute: "Som alternado." };

    const platform = getPlatform(ctx);
    if (platform !== "win32") {
      const execFn = getExecFile(ctx);
      if (platform === "darwin") {
        const script =
          action === "mute"
            ? "set volume output muted (not (output muted of (get volume settings)))"
            : action === "down"
              ? "set volume output volume ((output volume of (get volume settings)) - 10)"
              : "set volume output volume ((output volume of (get volume settings)) + 10)";
        const res = await execFileSafe("osascript", ["-e", script], {}, execFn);
        if (!res.ok) {
          return {
            status: "error",
            reply: res.missing
              ? "Ferramenta 'osascript' não encontrada no macOS."
              : "Não consegui ajustar o volume no macOS.",
          };
        }
        return { status: "ok", reply: labels[action] };
      }

      if (platform === "linux") {
        const pactlArgs =
          action === "mute"
            ? ["set-sink-mute", "@DEFAULT_SINK@", "toggle"]
            : action === "down"
              ? ["set-sink-volume", "@DEFAULT_SINK@", "-10%"]
              : ["set-sink-volume", "@DEFAULT_SINK@", "+10%"];
        const amixerArgs =
          action === "mute"
            ? ["-q", "sset", "Master", "toggle"]
            : action === "down"
              ? ["-q", "sset", "Master", "10%-"]
              : ["-q", "sset", "Master", "10%+"];
        const res = await tryExecChain(
          [
            { cmd: "pactl", args: pactlArgs },
            { cmd: "amixer", args: amixerArgs },
          ],
          execFn
        );
        if (!res.ok) {
          return {
            status: "error",
            reply: res.allMissing
              ? "Para controlar o volume no Linux, instale 'pactl' (pulseaudio-utils) ou 'amixer' (alsa-utils)."
              : "Não consegui ajustar o volume no Linux.",
          };
        }
        return { status: "ok", reply: labels[action] };
      }

      return { status: "error", reply: `Sistema operacional não suportado: ${platform}.` };
    }

    const keyChar = action === "mute" ? "[char]173" : action === "down" ? "[char]174" : "[char]175";
    const repeat = action === "mute" ? 1 : 3;
    const ps = `$w=New-Object -ComObject WScript.Shell; 1..${repeat}|%{ $w.SendKeys(${keyChar}) }`;
    await execFileAsync("powershell.exe", ["-NoProfile", "-Command", ps], { shell: false });

    return { status: "ok", reply: labels[action] };
  },
};
