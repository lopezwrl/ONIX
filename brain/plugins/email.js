import { fetchUnreadSummary } from "../src/integrations/email_oauth.js";

export default {
  name: "email_read",
  description: "Lê contagem, assuntos ou busca e-mails (ex.: código do GitHub) via OAuth 2.0 oficial.",
  phrases: [
    "quantos emails novos tenho",
    "quantos e-mails novos tenho",
    "leia o assunto dos ultimos emails",
    "leia o assunto dos ultimos e-mails",
    "email do github",
    "codigo do github no email",
    "desconectar email",
    "desligar email",
  ],
  risk: "medium",
  parametersSchema: {
    type: "object",
    additionalProperties: false,
    properties: {
      mode: { type: "string", enum: ["count", "subjects", "search", "disconnect"] },
      query: { type: "string", maxLength: 100 },
    },
  },
  async execute(args, ctx) {
    const norm = (ctx.transcript || "").toLowerCase();
    if (args?.mode === "disconnect" || norm.includes("desconectar") || norm.includes("desligar")) {
      ctx.setIntegrationEnabled("email", false);
      return { status: "ok", reply: "Integração de e-mail desligada." };
    }

    if (!ctx.isIntegrationEnabled("email")) {
      return { status: "disabled", reply: "A integração de e-mail está desligada no menu." };
    }

    const searchQuery = args?.query || (norm.includes("github") ? "github" : "");
    const res = await fetchUnreadSummary({
      provider: ctx.config?.integrations?.email?.provider || "gmail",
      searchQuery,
      egressLogger: ctx.egressLogger,
      fetchFn: ctx.fetchFn,
    });
    if (res.status !== "ok") return res;

    if (searchQuery || args?.mode === "search") {
      if (!res.subjects.length) {
        return { status: "ok", reply: `Não encontrei e-mails recentes sobre ${searchQuery}.` };
      }
      const firstSnippet = res.previews?.[0] ? ` Trecho: ${res.previews[0].slice(0, 120)}` : "";
      return { status: "ok", reply: `Encontrei: ${res.subjects[0]}.${firstSnippet}` };
    }

    if (args?.mode === "subjects" || norm.includes("assunto")) {
      if (!res.subjects.length) {
        return { status: "ok", reply: "Você não tem e-mails não lidos." };
      }
      return { status: "ok", reply: `Assuntos recentes: ${res.subjects.join("; ")}.` };
    }
    return { status: "ok", reply: `Você tem ${res.unreadCount} e-mails novos.` };
  },
};
