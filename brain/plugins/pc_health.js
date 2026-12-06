import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export async function inspectSystemHealth({ execFileFn = execFileAsync } = {}) {
  const freeRamMb = Math.round(os.freemem() / 1048576);
  const totalRamMb = Math.round(os.totalmem() / 1048576);
  const ramUsedPct = Math.round(((totalRamMb - freeRamMb) / totalRamMb) * 100);

  let freeDiskGb = null;
  let tempFilesCount = 0;
  try {
    const tmpDir = os.tmpdir();
    if (fs.existsSync(tmpDir)) {
      tempFilesCount = fs.readdirSync(tmpDir).length;
    }
  } catch {}

  if (process.platform === "win32") {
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
  }

  return { freeRamMb, totalRamMb, ramUsedPct, freeDiskGb, tempFilesCount };
}

export default {
  name: "pc_health",
  description: "Diagnostica a saúde do PC (RAM, disco livre, arquivos temporários e atualizações pendentes).",
  phrases: [
    "saude do computador",
    "diagnostico do computador",
    "diagnostico do pc",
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
    const parts = [
      `Memória RAM em ${health.ramUsedPct} por cento (${health.freeRamMb} megabytes livres).`,
    ];
    if (health.freeDiskGb !== null) {
      parts.push(`Disco C com ${String(health.freeDiskGb).replace(".", ",")} gigabytes livres.`);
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
