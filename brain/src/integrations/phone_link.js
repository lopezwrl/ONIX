import { execFile } from "node:child_process";
import { promisify } from "node:util";

const defaultExecFile = promisify(execFile);

/**
 * Controls a paired Android phone via KDE Connect CLI or ADB (strictly allowlisted, shell: false).
 */
export async function controlPairedPhone({
  action,
  url = "",
  execFileFn = defaultExecFile,
}) {
  if (action === "ring") {
    try {
      await execFileFn("kdeconnect-cli", ["--ring"], { shell: false, timeout: 6000 });
      return { status: "ok", reply: "Fazendo seu celular tocar pelo KDE Connect." };
    } catch {
      return {
        status: "error",
        reply: "KDE Connect não encontrado ou celular desconectado no mesmo Wi-Fi.",
      };
    }
  }

  if (action === "battery") {
    try {
      const { stdout } = await execFileFn("adb", ["shell", "dumpsys", "battery"], {
        shell: false,
        timeout: 6000,
      });
      const match = stdout.match(/level:\s*(\d+)/i);
      if (match) {
        return { status: "ok", reply: `A bateria do seu celular está em ${match[1]} por cento.` };
      }
      return { status: "error", reply: "Não consegui ler o nível de bateria via ADB." };
    } catch {
      return {
        status: "error",
        reply: "ADB não disponível ou celular não conectado para checar bateria.",
      };
    }
  }

  if (action === "send_link") {
    if (!String(url).startsWith("https://")) {
      return { status: "denied", reply: "Apenas links HTTPS seguros podem ser enviados ao celular." };
    }
    try {
      await execFileFn("kdeconnect-cli", ["--share", url], { shell: false, timeout: 6000 });
      return { status: "ok", reply: "Link enviado para o seu celular." };
    } catch {
      return { status: "error", reply: "Não foi possível enviar o link pelo KDE Connect." };
    }
  }

  return { status: "denied", reply: "Ação móvel não permitida." };
}
