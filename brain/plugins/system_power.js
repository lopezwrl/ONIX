import { execFile } from "node:child_process";

export default {
  name: "system_power",
  description: "Desliga ou reinicia o computador (risco alto, exige confirmação + PIN).",
  phrases: ["desligar computador", "desligar o pc", "reiniciar computador"],
  risk: "high",
  parametersSchema: {
    type: "object",
    additionalProperties: false,
    properties: {
      mode: { type: "string", enum: ["shutdown", "restart"] },
    },
  },
  async execute(args, ctx) {
    const norm = (ctx.transcript || "").toLowerCase();
    const isRestart = args?.mode === "restart" || norm.includes("reiniciar");
    if (ctx.dryRun) {
      return {
        status: "ok",
        reply: isRestart ? "Reiniciaria o computador." : "Desligaria o computador.",
      };
    }
    const flag = isRestart ? "/r" : "/s";
    execFile("shutdown.exe", [flag, "/t", "15"], { shell: false }, () => {});
    return {
      status: "ok",
      reply: isRestart
        ? "Computador será reiniciado em 15 segundos."
        : "Computador será desligado em 15 segundos.",
    };
  },
};
