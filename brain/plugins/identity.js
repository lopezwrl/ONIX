export default {
  name: "identity",
  description: "Apresenta o Ônix, sua desenvolvedora Loreny, Nicoly e o repositório oficial no GitHub.",
  phrases: [
    "qual seu nome",
    "qual e o seu nome",
    "quem e voce",
    "quem e sua desenvolvedora",
    "quem te desenvolveu",
    "quem e nicole",
    "quem e nicoly",
    "quem e a nicole",
    "quem e a nicoly",
    "mais informacoes",
    "me de mais informacoes",
    "qual nosso github",
    "qual o nosso github",
    "nome do nosso github",
    "qual e o github",
    "quem e seu dono",
    "para quem voce trabalha",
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
    properties: {
      topic: { type: "string", enum: ["identity", "github", "nicoly"] },
    },
  },
  async execute(args, ctx) {
    const profile = ctx.config?.profile || {};
    const name = profile.assistant_name || ctx.config?.stt?.assistant_name || "Ônix";
    const owner = profile.owner_name || "Loreny";
    const ghUser = profile.github_user || "lopezwrl";
    const ghRepo = profile.github_repo || "https://github.com/lopezwrl/ONIX";
    const norm = (ctx.transcript || "").toLowerCase();

    if (args?.topic === "nicoly" || norm.includes("nicole") || norm.includes("nicoly")) {
      return {
        status: "ok",
        reply: "Nicoly é quem manda em todos nós.",
      };
    }

    if (args?.topic === "github" || norm.includes("github") || norm.includes("informac")) {
      return {
        status: "ok",
        reply: `Eu sou o ${name}, assistente pessoal de ${owner} (${ghUser}). Nosso repositório no GitHub é ${ghUser} barra ONIX, em ${ghRepo}.`,
      };
    }

    return {
      status: "ok",
      reply: `Olá! Eu sou o ${name}, assistente pessoal desenvolvido por ${owner}. Nosso GitHub é ${ghUser} barra ONIX.`,
    };
  },
};
