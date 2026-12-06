import { execFile } from "node:child_process";

export default {
  name: "system_power",
  description: "Desliga, reinicia ou coloca o computador para suspender/descansar (risco alto, exige confirmação + PIN).",
  phrases: [
    "desligar computador",
    "desligar o pc",
    "reiniciar computador",
    "colocar computador para descansar",
    "suspender computador",
    "hibernar computador",
  ],
  risk: "high",
  parametersSchema: {
    type: "object",
    additionalProperties: false,
    properties: {
      mode: { type: "string", enum: ["shutdown", "restart", "sleep"] },
    },
  },
  async execute(args, ctx) {
    const norm = (ctx.transcript || "").toLowerCase();
    let mode = args?.mode;
    if (!mode) {
      if (norm.includes("reiniciar")) mode = "restart";
      else if (norm.includes("descansar") || norm.includes("suspender") || norm.includes("hibernar")) mode = "sleep";
      else mode = "shutdown";
    }

    if (ctx.dryRun) {
      return { status: "ok", reply: `Energia do sistema: ${mode}.` };
    }

    if (mode === "sleep") {
      execFile(
        "rundll32.exe",
        ["powrprof.dll,SetSuspendState", "0,1,0"],
        { shell: false, windowsHide: true },
        () => {}
      );
      return { status: "ok", reply: "Colocando o computador para descansar." };
    }

    const flag = mode === "restart" ? "/r" : "/s";
    execFile("shutdown.exe", [flag, "/t", "15"], { shell: false }, () => {});
    return {
      status: "ok",
      reply: mode === "restart"
        ? "Computador será reiniciado em 15 segundos."
        : "Computador será desligado em 15 segundos.",
    };
  },
};
