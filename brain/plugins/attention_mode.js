export default {
  name: "attention_mode",
  description: "Ativa ou desativa o Modo Atento contínuo (falar comandos sem repetir Ônix).",
  phrases: [
    "fique atento",
    "ficar atento",
    "modo atento",
    "atencao total",
    "descansar",
    "pode descansar",
    "parar de escutar",
    "modo dormindo",
  ],
  risk: "low",
  parametersSchema: {
    type: "object",
    additionalProperties: false,
    properties: {
      active: { type: "boolean" },
    },
  },
  async execute(args, ctx) {
    const norm = (ctx.transcript || "").toLowerCase();
    const enable =
      typeof args?.active === "boolean"
        ? args.active
        : !(norm.includes("descansar") || norm.includes("parar") || norm.includes("dormindo"));

    return {
      status: "ok",
      controlAction: enable ? "continuous_on" : "continuous_off",
      reply: enable
        ? "Modo atento ativado. Pode falar seus comandos direto, sem precisar repetir Ônix."
        : "Voltando para o modo dormindo. É só chamar Ônix quando precisar.",
    };
  },
};
