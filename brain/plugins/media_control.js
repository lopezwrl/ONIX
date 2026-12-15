import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { getExecFile, getPlatform, tryExecChain } from "../src/os_helpers.js";

const execFileAsync = promisify(execFile);

const PT_NUMBER_WORDS = {
  uma: 1,
  um: 1,
  duas: 2,
  dois: 2,
  tres: 3,
  quatro: 4,
  cinco: 5,
  seis: 6,
  sete: 7,
  oito: 8,
  nove: 9,
  dez: 10,
};

function extractTrackCount(rawCount, normTranscript) {
  if (Number.isFinite(Number(rawCount)) && Number(rawCount) >= 1) {
    return Math.min(10, Math.max(1, Math.round(Number(rawCount))));
  }
  const digitMatch = String(normTranscript || "").match(/\b(\d{1,2})\s*(?:musicas?|faixas?)?\b/);
  if (digitMatch) {
    const n = Number(digitMatch[1]);
    if (n >= 1 && n <= 10) return n;
  }
  for (const [word, num] of Object.entries(PT_NUMBER_WORDS)) {
    if (new RegExp(`\\b${word}\\b`, "i").test(normTranscript || "")) {
      return num;
    }
  }
  return 1;
}

export default {
  name: "media_control",
  description: "Controla reprodução de mídia no PC (pausar, retornar, pular/saltar N músicas, voltar N músicas).",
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
    "saltar musica",
    "saltar musicas",
    "pular duas musicas",
    "saltar duas musicas",
    "avancar musica",
    "musica anterior",
    "voltar musica",
    "voltar a musica",
    "voltar duas musicas",
    "tocar de novo",
    "repetir musica",
  ],
  risk: "low",
  parametersSchema: {
    type: "object",
    additionalProperties: false,
    properties: {
      action: { type: "string", enum: ["play_pause", "pause", "resume", "next", "prev"] },
      count: { type: "integer", minimum: 1, maximum: 10 },
    },
  },
  async execute(args, ctx) {
    const norm = (ctx.transcript || "").toLowerCase();
    let action = args?.action;
    if (!action) {
      if (norm.includes("proxima") || norm.includes("pular") || norm.includes("pula") || norm.includes("saltar") || norm.includes("salta") || norm.includes("avancar") || norm.includes("avanca")) action = "next";
      else if (norm.includes("anterior") || norm.includes("voltar") || norm.includes("volta") || norm.includes("de novo") || norm.includes("repetir")) action = "prev";
      else if (norm.includes("paus") || norm.includes("para")) action = "pause";
      else if (norm.includes("retorn") || norm.includes("retom") || norm.includes("continu") || norm.includes("play")) action = "resume";
      else action = "play_pause";
    }
    const normalizedAction = action === "pause" || action === "resume" ? "play_pause" : action;
    const count = normalizedAction === "next" || normalizedAction === "prev"
      ? extractTrackCount(args?.count, norm)
      : 1;
    const isPauseIntent = action === "pause" || (action === "play_pause" && (norm.includes("paus") || norm.includes("para")));
    const mediaStateCtrl = isPauseIntent ? "media_paused" : "media_resumed";

    const labels = {
      play_pause: isPauseIntent ? "Música pausada." : "Retornando a música.",
      next: count > 1 ? `Pulando ${count} músicas.` : "Pulando para a próxima música.",
      prev: count > 1 ? `Voltando ${count} músicas.` : "Voltando para a música anterior.",
    };

    if (ctx.dryRun) {
      return { status: "ok", controlAction: mediaStateCtrl, count, reply: `Mídia: ${normalizedAction}.` };
    }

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
      `for ($i = 0; $i -lt ${count}; $i++) { ` +
      `[OnixMediaKey]::keybd_event(${vkHex}, 0, 0, [UIntPtr]::Zero); ` +
      `[OnixMediaKey]::keybd_event(${vkHex}, 0, 2, [UIntPtr]::Zero); ` +
      `if ($i -lt ${count - 1}) { Start-Sleep -Milliseconds 140 } }`;
    const execFn = ctx.execFileFn || execFileAsync;
    await execFn("powershell.exe", ["-NoProfile", "-WindowStyle", "Hidden", "-Command", ps], {
      shell: false,
      timeout: 6000,
      windowsHide: true,
    });
    return { status: "ok", controlAction: mediaStateCtrl, count, reply: labels[normalizedAction] };
  },
};
