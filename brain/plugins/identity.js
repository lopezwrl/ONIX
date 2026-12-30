import { buildDynamicGreeting } from "../src/briefing.js";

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
    "se apresente",
    "apresente se",
    "estou gravando",
    "gravando um video",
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
      topic: { type: "string", enum: ["identity", "presentation", "github", "nicoly", "age", "capabilities"] },
    },
  },
  async execute(args, ctx) {
    const profile = ctx.config?.profile || {};
    const name = profile.assistant_name || ctx.config?.stt?.assistant_name || "Ônix";
    const owner = profile.owner_name || "Usuário";
    const developer = profile.developer_name || "Loreny";
    const computer = profile.computer_name || "";
    const ghUser = profile.github_user || "lopezwrl";
    const ghRepo = profile.github_repo || "https://github.com/lopezwrl/ONIX";
    const norm = (ctx.transcript || "").toLowerCase();

    if (
      args?.topic === "presentation" ||
      norm.includes("se apresente") ||
      norm.includes("apresente") ||
      norm.includes("estou gravando") ||
      norm.includes("gravando")
    ) {
      return {
        status: "ok",
        reply:
          `Olá! Eu sou o ${name}, projeto open source criado por ${developer}, inspirado no Jarvis, atualmente rodando neste computador para ${owner}. ` +
          "Eu já consigo tocar e controlar músicas no YouTube Music, ajustar o brilho e o volume do computador, pesquisar e resumir assuntos na web, redigir e-mails, criar arquivos na área de trabalho e diagnosticar o sistema. " +
          "E aí, querem escutar alguma música? É só pedir!",
      };
    }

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

    if (
      norm.includes("oi onix") ||
      norm.includes("ola onix") ||
      norm.includes("bom dia") ||
      norm.includes("boa tarde") ||
      norm.includes("boa noite")
    ) {
      const reply = await buildDynamicGreeting({
        config: ctx.config,
        isIntegrationEnabled: ctx.isIntegrationEnabled,
        egressLogger: ctx.egressLogger,
        fetchFn: ctx.fetchFn,
        isFirstWake: (ctx.recentGreetings || []).length === 0,
        recentGreetings: ctx.recentGreetings || [],
        includeOnline: !ctx.dryRun,
      });
      if (Array.isArray(ctx.recentGreetings) && reply) {
        ctx.recentGreetings.push(reply);
        if (ctx.recentGreetings.length > 5) ctx.recentGreetings.splice(0, ctx.recentGreetings.length - 5);
      }
      return { status: "ok", reply };
    }

    if (norm.includes("desenvolvedor") || norm.includes("te desenvolveu")) {
      const pcInfo = computer ? ` (${computer})` : "";
      return {
        status: "ok",
        reply: `Fui criado e desenvolvido por ${developer} no projeto open source ${ghUser}/ONIX. Neste computador${pcInfo}, estou atendendo ${owner}.`,
      };
    }

    if (norm.includes("seu dono") || norm.includes("trabalha")) {
      const pcInfo = computer ? ` (${computer})` : "";
      return {
        status: "ok",
        reply: `Neste computador${pcInfo}, eu sou o assistente pessoal de ${owner} (desenvolvido por ${developer}, open source em ${ghUser}/ONIX).`,
      };
    }

    return {
      status: "ok",
      reply: `Olá, ${owner}! Eu sou o ${name}, assistente open source desenvolvido por ${developer} (${ghUser}/ONIX).`,
    };
  },
};
