import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export async function sampleCpuLoadPct(sampleMs = 120) {
  const snapshot = () => {
    let idle = 0;
    let total = 0;
    for (const cpu of os.cpus() || []) {
      const t = cpu.times || {};
      idle += Number(t.idle || 0);
      total += Number(t.user || 0) + Number(t.nice || 0) + Number(t.sys || 0) + Number(t.irq || 0) + Number(t.idle || 0);
    }
    return { idle, total };
  };
  const a = snapshot();
  if (!a.total) return null;
  await new Promise((r) => setTimeout(r, Math.max(40, sampleMs)));
  const b = snapshot();
  const totalDelta = b.total - a.total;
  const idleDelta = b.idle - a.idle;
  if (totalDelta <= 0) return null;
  return Math.max(0, Math.min(100, Math.round(((totalDelta - idleDelta) / totalDelta) * 100)));
}

export async function inspectSystemHealth({
  execFileFn = execFileAsync,
  cpuSampleMs = 120,
  includeDiskAndTop = true,
} = {}) {
  const freeRamMb = Math.round(os.freemem() / 1048576);
  const totalRamMb = Math.round(os.totalmem() / 1048576);
  const ramUsedPct = Math.round(((totalRamMb - freeRamMb) / totalRamMb) * 100);
  const cpuLoadPct = await sampleCpuLoadPct(cpuSampleMs);

  let freeDiskGb = null;
  let tempFilesCount = 0;
  let topProcesses = [];
  if (includeDiskAndTop) {
    try {
      const tmpDir = os.tmpdir();
      if (fs.existsSync(tmpDir)) {
        tempFilesCount = fs.readdirSync(tmpDir).length;
      }
    } catch {}
  }

  if (includeDiskAndTop && process.platform === "win32") {
    try {
      const { stdout } = await execFileFn(
        "powershell.exe",
        ["-NoProfile", "-Command", "(Get-PSDrive C).Free"],
        { shell: false, timeout: 4000, windowsHide: true }
      );
      const bytes = Number(stdout.trim());
      if (Number.isFinite(bytes) && bytes > 0) {
        freeDiskGb = Number((bytes / 1073741824).toFixed(1));
      }
    } catch {}
    try {
      const { stdout } = await execFileFn(
        "powershell.exe",
        [
          "-NoProfile",
          "-Command",
          "Get-Process | Sort-Object WorkingSet64 -Descending | Select-Object -First 3 | ForEach-Object { \"$($_.ProcessName):$([math]::Round($_.WorkingSet64/1MB))\" }",
        ],
        { shell: false, timeout: 4000, windowsHide: true }
      );
      topProcesses = stdout
        .split(/\r?\n/)
        .map((s) => s.trim())
        .filter(Boolean)
        .slice(0, 3);
    } catch {}
  }

  return { freeRamMb, totalRamMb, ramUsedPct, cpuLoadPct, freeDiskGb, tempFilesCount, topProcesses };
}

export default {
  name: "pc_health",
  description: "Diagnostica a saúde do PC (CPU, RAM, disco livre, arquivos temporários e atualizações pendentes).",
  phrases: [
    "saude do computador",
    "diagnostico do computador",
    "diagnostico do pc",
    "como esta o processador",
    "como esta a cpu",
    "uso de cpu",
    "por que esta travando",
    "o que esta puxando memoria",
    "qual programa puxa mais memoria",
    "tem algo para limpar",
    "verificar atualizacoes",
    "tem atualizacao",
  ],
  risk: "low",
  parametersSchema: {
    type: "object",
    additionalProperties: false,
    properties: {
      checkUpdates: { type: "boolean" },
    },
  },
  async execute(args, ctx) {
    const norm = (ctx.transcript || "").toLowerCase();
    const health = await inspectSystemHealth({ execFileFn: ctx.execFileFn || execFileAsync });
    const parts = [];
    if (health.cpuLoadPct !== null && health.cpuLoadPct !== undefined) {
      parts.push(`Processador em ${health.cpuLoadPct} por cento.`);
    }
    parts.push(`Memória RAM em ${health.ramUsedPct} por cento (${health.freeRamMb} megabytes livres).`);
    if (health.freeDiskGb !== null) {
      parts.push(`Disco C com ${String(health.freeDiskGb).replace(".", ",")} gigabytes livres.`);
    }
    if (health.topProcesses && health.topProcesses.length) {
      const formatted = health.topProcesses
        .map((p) => {
          const [name, mb] = p.split(":");
          return `${name} (${mb} megas)`;
        })
        .join(", ");
      parts.push(`Os que mais puxam memória agora são: ${formatted}.`);
    }
    if (health.tempFilesCount > 20) {
      parts.push(`Encontrei ${health.tempFilesCount} itens na pasta temporária. Quer que eu limpe?`);
    }

    if (args?.checkUpdates || norm.includes("atualiz")) {
      if (ctx.dryRun) {
        parts.push("Verificaria atualizações via winget.");
      } else {
        try {
          const { stdout } = await execFileAsync("winget", ["upgrade"], {
            shell: false,
            timeout: 12000,
            windowsHide: true,
          });
          const lines = stdout
            .split(/\r?\n/)
            .filter((l) => l.includes("winget") || /\d+\.\d+/.test(l));
          parts.push(
            lines.length > 2
              ? `Existem cerca de ${Math.min(lines.length, 20)} atualizações disponíveis. Quer que eu atualize os programas?`
              : "Seus programas principais parecem atualizados."
          );
        } catch {
          parts.push("Não consegui consultar o winget agora.");
        }
      }
    }

    return { status: "ok", reply: parts.join(" ") };
  },
};
