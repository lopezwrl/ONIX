export default {
  name: "identity",
  description: "Apresenta o assistente pessoal Ônix e responde saudações.",
  phrases: [
    "qual seu nome",
    "qual e o seu nome",
    "quem e voce",
    "oi onix",
    "ola onix",
    "bom dia onix",
    "boa tarde onix",
    "boa noite onix",
  ],
  risk: "low",
  parametersSchema: {
    type: "object",
    additionalProperties: false,
    properties: {},
  },
  async execute(_args, ctx) {
    const name = ctx.config?.stt?.assistant_name || "Ônix";
    return {
      status: "ok",
      reply: `Olá! Eu sou o ${name}, seu assistente pessoal. Pode falar seu comando.`,
    };
  },
};
