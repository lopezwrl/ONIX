import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

function formatMinutesPt(mins) {
  const m = Number(mins);
  if (!Number.isFinite(m) || m <= 0 || m > 1440) return "";
  const h = Math.floor(m / 60);
  const rem = Math.round(m % 60);
  if (h > 0 && rem > 0) return `${h} hora${h > 1 ? "s" : ""} e ${rem} minuto${rem > 1 ? "s" : ""}`;
  if (h > 0) return `${h} hora${h > 1 ? "s" : ""}`;
  return `${rem} minuto${rem > 1 ? "s" : ""}`;
}

export async function inspectBattery({ execFileFn = execFileAsync, platform = process.platform } = {}) {
  if (platform === "win32") {
    try {
      const { stdout } = await execFileFn(
        "powershell.exe",
        [
          "-NoProfile",
          "-Command",
          "Get-CimInstance -ClassName Win32_Battery | Select-Object -First 1 EstimatedChargeRemaining,EstimatedRunTime,BatteryStatus | ConvertTo-Json -Compress",
        ],
        { shell: false, timeout: 5000, windowsHide: true }
      );
      const raw = String(stdout || "").trim();
      if (!raw) {
        return { status: "ok", hasBattery: false, reply: "Não detectei bateria neste computador (parece ser um desktop ou está sem bateria)." };
      }
      const data = JSON.parse(raw);
      const pct = Number(data?.EstimatedChargeRemaining);
      const status = Number(data?.BatteryStatus);
      const runMin = Number(data?.EstimatedRunTime);
      const isCharging = status === 2 || status === 6 || status === 7 || status === 8 || status === 9;
      const timeStr = !isCharging ? formatMinutesPt(runMin) : "";

      if (isCharging) {
        return {
          status: "ok",
          hasBattery: true,
          percent: pct,
          charging: true,
          reply: `A bateria do seu notebook está em ${pct} por cento e conectada na tomada (carregando).`,
        };
      }
      const timePart = timeStr ? `, com cerca de ${timeStr} restantes até descarregar` : "";
      return {
        status: "ok",
        hasBattery: true,
        percent: pct,
        charging: false,
        estimatedMinutes: runMin,
        reply: `A bateria do seu notebook está em ${pct} por cento${timePart}.`,
      };
    } catch {
      return { status: "error", reply: "Não consegui ler o status da bateria agora." };
    }
  }
  return { status: "error", reply: "Leitura de bateria disponível apenas no Windows neste momento." };
}

function resolveSafeInspectDir(locationHint = "") {
  const norm = String(locationHint || "").toLowerCase();
  const home = os.homedir();
  if (norm.includes("disco c") || norm.includes("c:") || norm === "c") {
    return { label: "Disco C", targetPath: "C:\\" };
  }
  if (norm.includes("area de trabalho") || norm.includes("desktop")) {
    return { label: "Área de Trabalho", targetPath: path.join(home, "Desktop") };
  }
  if (norm.includes("documento")) {
    return { label: "Documentos", targetPath: path.join(home, "Documents") };
  }
  if (norm.includes("download")) {
    return { label: "Downloads", targetPath: path.join(home, "Downloads") };
  }
  return { label: "pasta do usuário", targetPath: home };
}

export default {
  name: "pc_inspect",
  description: "Consulta bateria do notebook, espaço no disco C, contagem/nomes de pastas e quantos programas estão instalados.",
  phrases: [
    "quanto de bateria",
    "nivel da bateria",
    "bateria do notebook",
    "ate o notebook descarregar",
    "quantos programas instalados",
    "quantos programas tem",
    "quantas coisas foram instaladas",
    "quantas pastas tem",
    "quais nomes das pastas",
    "pastas do disco c",
    "disco c do computador",
    "espaco no disco c",
  ],
  risk: "low",
  parametersSchema: {
    type: "object",
    additionalProperties: false,
    properties: {
      mode: { type: "string", enum: ["battery", "disk", "folders", "apps"] },
      location: { type: "string", maxLength: 80 },
      query: { type: "string", maxLength: 80 },
    },
  },
  async execute(args, ctx) {
    const norm = (ctx.transcript || "").toLowerCase();
    let mode = args?.mode;
    if (!mode) {
      if (norm.includes("bateria") || norm.includes("descarregar") || norm.includes("carregando")) mode = "battery";
      else if (norm.includes("programa") || norm.includes("instalad")) mode = "apps";
      else if (norm.includes("pasta") || norm.includes("arquivo")) mode = "folders";
      else if (norm.includes("disco") || norm.includes("espaco")) mode = "disk";
      else mode = "battery";
    }

    const execFn = ctx.execFileFn || execFileAsync;

    if (mode === "battery") {
      return inspectBattery({ execFileFn: execFn });
    }

    if (mode === "disk") {
      if (process.platform === "win32") {
        try {
          const { stdout } = await execFileFn(
            "powershell.exe",
            [
              "-NoProfile",
              "-Command",
              "$d = Get-PSDrive C; \"$($d.Free)|$($d.Used)\"",
            ],
            { shell: false, timeout: 4000, windowsHide: true }
          );
          const [freeB, usedB] = String(stdout || "").trim().split("|").map(Number);
          if (Number.isFinite(freeB) && Number.isFinite(usedB)) {
            const freeGb = (freeB / 1073741824).toFixed(1).replace(".", ",");
            const usedGb = (usedB / 1073741824).toFixed(1).replace(".", ",");
            const totalGb = ((freeB + usedB) / 1073741824).toFixed(1).replace(".", ",");
            return {
              status: "ok",
              reply: `No Disco C, você tem ${freeGb} gigabytes livres de ${totalGb} gigabytes no total (${usedGb} gigabytes usados).`,
            };
          }
        } catch {}
      }
      return { status: "error", reply: "Não consegui ler o espaço do Disco C agora." };
    }

    if (mode === "folders") {
      const { label, targetPath } = resolveSafeInspectDir(args?.location || norm);
      try {
        const entries = fs.readdirSync(targetPath, { withFileTypes: true });
        const dirs = entries
          .filter((e) => e.isDirectory() && !e.name.startsWith(".") && !e.name.startsWith("$"))
          .map((e) => e.name);
        const filesCount = entries.filter((e) => e.isFile()).length;
        const preview = dirs.slice(0, 8).join(", ");
        const more = dirs.length > 8 ? ` e mais ${dirs.length - 8}` : "";
        return {
          status: "ok",
          folders: dirs,
          filesCount,
          reply: `Em ${label}, encontrei ${dirs.length} pasta(s) e ${filesCount} arquivo(s). Principais pastas: ${preview || "nenhuma"}${more}.`,
        };
      } catch {
        return { status: "error", reply: `Não consegui listar as pastas em ${label}.` };
      }
    }

    if (mode === "apps") {
      const installed = ctx.systemProfile?.installedApps || {};
      const names = Object.keys(installed);
      const q = String(args?.query || "").toLowerCase().trim();
      if (q) {
        const matches = names.filter((n) => n.includes(q));
        if (matches.length) {
          return {
            status: "ok",
            reply: `Sim, encontrei ${matches.slice(0, 4).join(", ")} instalado no seu notebook.`,
          };
        }
        return {
          status: "ok",
          reply: `Não vi "${q}" no índice rápido do Menu Iniciar, mas posso tentar abrir pelo nome se estiver instalado.`,
        };
      }
      const sample = names.slice(0, 6).join(", ");
      return {
        status: "ok",
        count: names.length,
        reply: `Encontrei ${names.length} atalhos de programas instalados no Menu Iniciar, incluindo: ${sample || "nenhum mapeado"}.`,
      };
    }

    return { status: "error", reply: "Não entendi o que deseja inspecionar no notebook." };
  },
};
