import os from "node:os";

export default {
  name: "system_status",
  description: "Informa memória RAM livre/total, tempo ligado e status do PC.",
  phrases: [
    "quanto de memoria eu tenho",
    "quanto de memoria ram",
    "como esta a memoria",
    "status do computador",
    "status do sistema",
  ],
  risk: "low",
  parametersSchema: {
    type: "object",
    additionalProperties: false,
    properties: {},
  },
  async execute() {
    const totalGb = (os.totalmem() / 1073741824).toFixed(2).replace(".", ",");
    const freeMb = Math.round(os.freemem() / 1048576);
    const freeGb = (os.freemem() / 1073741824).toFixed(2).replace(".", ",");
    const usedPct = Math.round(((os.totalmem() - os.freemem()) / os.totalmem()) * 100);
    return {
      status: "ok",
      reply: `Seu computador tem ${totalGb} gigabytes de RAM no total, com ${freeGb} gigabytes livres (${freeMb} megabytes), usando ${usedPct} por cento agora.`,
    };
  },
};
