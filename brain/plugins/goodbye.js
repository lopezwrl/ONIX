export default {
  name: "goodbye",
  description: "Encerra o Ônix por hoje e remove a esfera da tela.",
  phrases: [
    "por hoje e so",
    "onix por hoje e so",
    "pode descansar",
    "encerrar onix",
    "desligar assistente",
    "tchau onix",
  ],
  risk: "low",
  parametersSchema: {
    type: "object",
    additionalProperties: false,
    properties: {},
  },
  async execute(_args, ctx) {
    const name = ctx.config?.profile?.assistant_name || "Ônix";
    return {
      status: "ok",
      controlAction: "quit_app",
      reply: `Até logo! ${name} encerrando por hoje.`,
    };
  },
};
