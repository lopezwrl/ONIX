import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { getExecFile, getPlatform, tryExecChain } from "../src/os_helpers.js";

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
    "coloca para tocar",
    "colocar para tocar",
    "bota para tocar",
    "proxima musica",
    "pular musica",
    "musica anterior",
    "tocar de novo",
    "repetir musica",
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
      else if (norm.includes("anterior") || norm.includes("de novo") || norm.includes("repetir")) action = "prev";
      else action = "play_pause";
    }
    if (ctx.dryRun) {
      return { status: "ok", reply: `Mídia: ${action}.` };
    }
    const labels = {
      play_pause: "Reprodução alternada.",
      next: "Pulando para a próxima música.",
      prev: "Voltando para a música anterior.",
    };

    const platform = getPlatform(ctx);
    if (platform !== "win32") {
      const execFn = getExecFile(ctx);
      if (platform === "darwin") {
        const verb = action === "next" ? "next track" : action === "prev" ? "previous track" : "playpause";
        const macScript = [
          `if application "Spotify" is running then`,
          `  tell application "Spotify" to ${verb}`,
          `else`,
          `  tell application "Music" to ${verb}`,
          `end if`,
        ].join("\n");
        const res = await tryExecChain(
          [
            { cmd: "osascript", args: ["-e", macScript] },
            {
              cmd: "nowplaying-cli",
              args: [action === "next" ? "next" : action === "prev" ? "previous" : "togglePlayPause"],
            },
          ],
          execFn
        );
        if (!res.ok) {
          return {
            status: "error",
            reply: res.allMissing
              ? "Ferramenta 'osascript' ou 'nowplaying-cli' não encontrada no macOS."
              : "Não consegui controlar a mídia no macOS.",
          };
        }
        return { status: "ok", reply: labels[action] };
      }

      if (platform === "linux") {
        const pctlArg = action === "next" ? "next" : action === "prev" ? "previous" : "play-pause";
        const xdoKey = action === "next" ? "XF86AudioNext" : action === "prev" ? "XF86AudioPrev" : "XF86AudioPlay";
        const res = await tryExecChain(
          [
            { cmd: "playerctl", args: [pctlArg] },
            { cmd: "xdotool", args: ["key", xdoKey] },
          ],
          execFn
        );
        if (!res.ok) {
          return {
            status: "error",
            reply: res.allMissing
              ? "Para controlar mídia no Linux, instale 'playerctl' ou 'xdotool'."
              : "Não consegui controlar a mídia no Linux.",
          };
        }
        return { status: "ok", reply: labels[action] };
      }

      return { status: "error", reply: `Sistema operacional não suportado: ${platform}.` };
    }

    const keyChar = action === "next" ? "[char]176" : action === "prev" ? "[char]177" : "[char]179";
    const ps = `$w=New-Object -ComObject WScript.Shell; $w.SendKeys(${keyChar})`;
    await execFileAsync("powershell.exe", ["-NoProfile", "-WindowStyle", "Hidden", "-Command", ps], {
      shell: false,
      windowsHide: true,
    });
    return { status: "ok", reply: labels[action] };
  },
};
