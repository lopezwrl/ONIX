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
    "parar a musica",
    "parar musica",
    "para a musica",
    "pausa",
    "pause",
    "continuar musica",
    "retornar musica",
    "retornar a musica",
    "retomar musica",
    "dar play",
    "coloca para tocar",
    "colocar para tocar",
    "bota para tocar",
    "proxima musica",
    "pular musica",
    "avancar musica",
    "musica anterior",
    "voltar musica",
    "voltar a musica",
    "tocar de novo",
    "repetir musica",
  ],
  risk: "low",
  parametersSchema: {
    type: "object",
    additionalProperties: false,
    properties: {
      action: { type: "string", enum: ["play_pause", "pause", "resume", "next", "prev"] },
    },
  },
  async execute(args, ctx) {
    const norm = (ctx.transcript || "").toLowerCase();
    let action = args?.action;
    if (!action) {
      if (norm.includes("proxima") || norm.includes("pular") || norm.includes("avancar")) action = "next";
      else if (norm.includes("anterior") || norm.includes("voltar") || norm.includes("de novo") || norm.includes("repetir")) action = "prev";
      else if (norm.includes("paus") || norm.includes("para")) action = "pause";
      else if (norm.includes("retorn") || norm.includes("retom") || norm.includes("continu") || norm.includes("play")) action = "resume";
      else action = "play_pause";
    }
    const normalizedAction = action === "pause" || action === "resume" ? "play_pause" : action;
    const isPauseIntent = action === "pause" || (action === "play_pause" && (norm.includes("paus") || norm.includes("para")));
    const mediaStateCtrl = isPauseIntent ? "media_paused" : "media_resumed";

    if (ctx.dryRun) {
      return { status: "ok", controlAction: mediaStateCtrl, reply: `Mídia: ${normalizedAction}.` };
    }
    const labels = {
      play_pause: isPauseIntent ? "Música pausada." : "Retornando a música.",
      next: "Pulando para a próxima música.",
      prev: "Voltando para a música anterior.",
    };

    const platform = getPlatform(ctx);
    if (platform !== "win32") {
      const execFn = getExecFile(ctx);
      if (platform === "darwin") {
        const verb = normalizedAction === "next" ? "next track" : normalizedAction === "prev" ? "previous track" : "playpause";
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
              args: [normalizedAction === "next" ? "next" : normalizedAction === "prev" ? "previous" : "togglePlayPause"],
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
        return { status: "ok", controlAction: mediaStateCtrl, reply: labels[normalizedAction] };
      }

      if (platform === "linux") {
        const pctlArg = normalizedAction === "next" ? "next" : normalizedAction === "prev" ? "previous" : "play-pause";
        const xdoKey = normalizedAction === "next" ? "XF86AudioNext" : normalizedAction === "prev" ? "XF86AudioPrev" : "XF86AudioPlay";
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
        return { status: "ok", controlAction: mediaStateCtrl, reply: labels[normalizedAction] };
      }

      return { status: "error", reply: `Sistema operacional não suportado: ${platform}.` };
    }

    // Windows Virtual-Key media codes via user32.dll keybd_event (WScript.SendKeys ignores media keys)
    const vkHex = normalizedAction === "next" ? "0xB0" : normalizedAction === "prev" ? "0xB1" : "0xB3";
    const ps =
      `Add-Type -TypeDefinition 'using System; using System.Runtime.InteropServices; ` +
      `public class OnixMediaKey { [DllImport("user32.dll")] public static extern void keybd_event(byte bVk, byte bScan, uint dwFlags, UIntPtr dwExtraInfo); }'; ` +
      `[OnixMediaKey]::keybd_event(${vkHex}, 0, 0, [UIntPtr]::Zero); ` +
      `[OnixMediaKey]::keybd_event(${vkHex}, 0, 2, [UIntPtr]::Zero);`;
    const execFn = ctx.execFileFn || execFileAsync;
    await execFn("powershell.exe", ["-NoProfile", "-WindowStyle", "Hidden", "-Command", ps], {
      shell: false,
      timeout: 5000,
      windowsHide: true,
    });
    return { status: "ok", controlAction: mediaStateCtrl, reply: labels[normalizedAction] };
  },
};
