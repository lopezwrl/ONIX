function formatAssistantAge(createdDateStr) {
  const created = new Date(`${createdDateStr || "2026-12-06"}T00:00:00`);
  const now = new Date();
  const diffDays = Math.max(0, Math.floor((now - created) / 86400000));
  if (diffDays === 0) return "Fui criado hoje mesmo, em 6 de dezembro de 2026!";
  if (diffDays < 30) return `Tenho ${diffDays} dias de vida, criado em 6 de dezembro de 2026.`;
  const months = Math.floor(diffDays / 30);
  if (months < 12) return `Tenho cerca de ${months} ${months === 1 ? "mês" : "meses"} de vida.`;
  const years = Math.floor(diffDays / 365);
  return `Tenho ${years} ${years === 1 ? "ano" : "anos"} de vida.`;
}

export default {
  name: "identity",
  description: "Apresenta o Ônix, idade, serviços/comandos disponíveis, desenvolvedora Loreny, Nicoly e GitHub.",
  phrases: [
    "qual seu nome",
    "qual e o seu nome",
    "quem e voce",
    "qual sua idade",
    "qual a sua idade",
    "quantos anos voce tem",
    "quando voce nasceu",
    "o que voce pode fazer",
    "o que voce faz",
    "quais seus servicos",
    "quais sao seus servicos",
    "quais seus comandos",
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
      topic: { type: "string", enum: ["identity", "github", "nicoly", "age", "capabilities"] },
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
      return { status: "ok", reply: "Nicoly é quem manda em todos nós." };
    }

    if (
      args?.topic === "age" ||
      norm.includes("idade") ||
      norm.includes("quantos anos") ||
      norm.includes("nasceu")
    ) {
      return { status: "ok", reply: formatAssistantAge(profile.created_date) };
    }

    if (
      args?.topic === "capabilities" ||
      norm.includes("pode fazer") ||
      norm.includes("voce faz") ||
      norm.includes("servicos") ||
      norm.includes("comandos")
    ) {
      return {
        status: "ok",
        reply:
          "Posso abrir aplicativos como WhatsApp e TeamViewer, pesquisar e tocar músicas no YouTube Music pelo Brave, abrir seus favoritos, controlar volume e mídia, consultar o clima, marcar timers, salvar notas criptografadas, ler seus e-mails e agenda Google, enviar mensagens e responder perguntas com o Gemini.",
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
