import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export default {
  name: "brightness",
  description: "Ajusta o brilho da tela do computador (aumentar, abaixar ou definir porcentagem).",
  phrases: [
    "abaixar brilho",
    "diminuir brilho",
    "aumentar brilho",
    "subir brilho",
    "ajustar brilho",
  ],
  risk: "low",
  parametersSchema: {
    type: "object",
    additionalProperties: false,
    properties: {
      action: { type: "string", enum: ["up", "down", "set"] },
      value: { type: "number", minimum: 0, maximum: 100 },
    },
  },
  async execute(args, ctx) {
    const norm = (ctx.transcript || "").toLowerCase();
    let action = args?.action;
    if (!action) {
      if (typeof args?.value === "number") action = "set";
      else if (norm.includes("aumentar") || norm.includes("subir")) action = "up";
      else action = "down";
    }
    const targetVal = typeof args?.value === "number" ? Math.max(0, Math.min(100, Math.round(args.value))) : null;

    if (ctx.dryRun) {
      return {
        status: "ok",
        reply: action === "set" ? `Brilho ajustado para ${targetVal} por cento.` : `Brilho ${action === "up" ? "aumentado" : "diminuído"}.`,
      };
    }
    if (process.platform !== "win32") {
      return { status: "error", reply: "Controle de brilho automático disponível apenas no Windows no momento." };
    }

    const ps =
      action === "set" && targetVal !== null
        ? `$m = Get-CimInstance -Namespace root/WMI -ClassName WmiMonitorBrightnessMethods -ErrorAction Stop; $m.WmiSetBrightness(1, ${targetVal}); Write-Output ${targetVal}`
        : `$cur = (Get-CimInstance -Namespace root/WMI -ClassName WmiMonitorBrightness -ErrorAction Stop).CurrentBrightness; $next = [Math]::Max(5, [Math]::Min(100, $cur + (${action === "up" ? 15 : -15}))); (Get-CimInstance -Namespace root/WMI -ClassName WmiMonitorBrightnessMethods -ErrorAction Stop).WmiSetBrightness(1, $next); Write-Output $next`;

    try {
      const execFn = ctx.execFileFn || execFileAsync;
      const { stdout } = await execFn(
        "powershell.exe",
        ["-NoProfile", "-WindowStyle", "Hidden", "-Command", ps],
        { shell: false, windowsHide: true, timeout: 5000 }
      );
      const finalLevel = String(stdout || "").trim();
      return {
        status: "ok",
        reply: finalLevel ? `Brilho ajustado para ${finalLevel} por cento.` : "Brilho ajustado.",
      };
    } catch {
      return {
        status: "error",
        reply: "Não consegui alterar o brilho (monitores externos nem sempre aceitam controle WMI).",
      };
    }
  },
};
