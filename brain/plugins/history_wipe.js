export default {
  name: "history_wipe",
  description: "Apaga todo o histórico do banco criptografado (risco alto).",
  phrases: ["apagar historico", "limpar todo o historico"],
  risk: "high",
  parametersSchema: {
    type: "object",
    additionalProperties: false,
    properties: {},
  },
  async execute(_args, ctx) {
    if (ctx.dryRun) {
      return { status: "ok", reply: "Apagaria todo o histórico." };
    }
    ctx.db.wipeAll();
    return { status: "ok", reply: "Todo o histórico local foi apagado." };
  },
};
