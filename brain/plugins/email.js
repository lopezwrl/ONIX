import { fetchUnreadSummary } from "../src/integrations/email_oauth.js";
import { sanitizeUntrustedEmailText } from "../src/email_sanitizer.js";

export default {
  name: "email_read",
  description: "Lê contagem, assuntos, notícias importantes, filtra spam/anúncios e aprende interesses via OAuth 2.0.",
  phrases: [
    "quantos emails novos tenho",
    "quantos e-mails novos tenho",
    "quais emails eu recebi",
    "quais e-mails eu recebi",
    "quais foram os emails que eu recebi",
    "leia o assunto dos ultimos emails",
    "leia o assunto dos ultimos e-mails",
    "emails importantes",
    "noticias que importam",
    "noticias importantes",
    "resumir meus emails",
    "quais spams chegaram",
    "quais anuncios chegaram",
    "reserva de hotel",
    "minha reserva",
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
      mode: {
        type: "string",
        enum: ["count", "subjects", "search", "news", "spam_ads", "set_interest", "add_vip", "block_sender", "disconnect"],
      },
      query: { type: "string", maxLength: 100 },
      topic: { type: "string", maxLength: 100 },
      sender: { type: "string", maxLength: 100 },
    },
  },
  async execute(args, ctx) {
    const norm = (ctx.transcript || "").toLowerCase();
    if (args?.mode === "disconnect" || norm.includes("desconectar") || norm.includes("desligar")) {
      ctx.setIntegrationEnabled("email", false);
      return { status: "ok", reply: "Integração de e-mail desligada." };
    }

    if (args?.mode === "set_interest") {
      const topic = String(args?.topic || args?.query || "").trim();
      if (!topic) return { status: "error", reply: "Diga qual tema ou assunto de notícia te interessa." };
      ctx.db?.addEmailPreference?.("interest", topic);
      return { status: "ok", reply: `Entendido! Passei a priorizar notícias e e-mails sobre ${topic}.` };
    }

    if (args?.mode === "add_vip") {
      const sender = String(args?.sender || args?.query || "").trim();
      if (!sender) return { status: "error", reply: "Diga o nome ou e-mail do remetente importante." };
      ctx.db?.addEmailPreference?.("vip", sender);
      return { status: "ok", reply: `Remetente ${sender} adicionado à sua lista prioritária.` };
    }

    if (args?.mode === "block_sender") {
      const sender = String(args?.sender || args?.query || "").trim();
      if (!sender) return { status: "error", reply: "Diga o nome ou e-mail do remetente para bloquear." };
      ctx.db?.addEmailPreference?.("blocked", sender);
      return { status: "ok", reply: `Remetente ${sender} marcado para ser ignorado como spam ou anúncio.` };
    }

    if (!ctx.isIntegrationEnabled("email")) {
      return { status: "disabled", reply: "A integração de e-mail está desligada no menu." };
    }

    const preferences = typeof ctx.db?.getEmailPreferences === "function" ? ctx.db.getEmailPreferences() : {};

    let searchQuery = String(args?.query || (norm.includes("github") ? "github" : "")).trim();
    if (!searchQuery && (norm.includes("hotel") || norm.includes("reserva") || norm.includes("hospedagem"))) {
      searchQuery = "hotel OR reserva OR hospedagem";
    } else if (searchQuery && !/\bOR\b/i.test(searchQuery) && /\b(hotel|reserva|hospedagem)\b/i.test(searchQuery)) {
      searchQuery = "hotel OR reserva OR hospedagem";
    }
    const res = await fetchUnreadSummary({
      provider: ctx.config?.integrations?.email?.provider || "gmail",
      maxSubjects: 5,
      searchQuery,
      filterPromotions: args?.mode !== "spam_ads",
      preferences,
      egressLogger: ctx.egressLogger,
      fetchFn: ctx.fetchFn,
    });
    if (res.status !== "ok") return res;

    if (args?.mode === "spam_ads" || norm.includes("spam") || norm.includes("anuncio")) {
      const spamCount = res.filteredSpam?.length || 0;
      const adsCount = res.filteredAds?.length || 0;
      if (!spamCount && !adsCount) {
        return { status: "ok", reply: "Não identifiquei spams nem anúncios entre seus e-mails recentes." };
      }
      const examples = [...(res.filteredSpam || []), ...(res.filteredAds || [])]
        .slice(0, 3)
        .map((it) => `${it.sender || "remetente"} (${it.reason})`);
      return {
        status: "ok",
        reply: `Identifiquei ${spamCount} spam(s) e ${adsCount} anúncio(s) filtrados automaticamente, como: ${examples.join("; ")}.`,
      };
    }

    if (searchQuery || args?.mode === "search") {
      if (!res.subjects.length) {
        return { status: "ok", reply: `Não encontrei e-mails sobre ${searchQuery.replace(/\s+OR\s+/gi, " ou ")}.` };
      }
      const cleanSubj = sanitizeUntrustedEmailText(res.subjects[0], { maxChars: 140 });
      const cleanPrev = sanitizeUntrustedEmailText(res.previews?.[0] || "", { maxChars: 220 });
      if (cleanSubj.suspicious || cleanPrev.suspicious) {
        ctx.db?.logAudit?.("email_prompt_injection_isolated", { sender: res.senders?.[0] || "" });
      }
      const sender = res.senders?.[0] ? `de ${res.senders[0]}: ` : "";
      const firstSnippet = cleanPrev.text ? ` ${cleanPrev.text}` : "";
      return { status: "ok", reply: `Encontrei ${sender}${cleanSubj.text}.${firstSnippet}` };
    }

    if (
      args?.mode === "subjects" ||
      args?.mode === "news" ||
      norm.includes("assunto") ||
      norm.includes("quais") ||
      norm.includes("recebi") ||
      norm.includes("resum") ||
      norm.includes("important") ||
      norm.includes("noticia")
    ) {
      const filteredTotal = (res.stats?.adsCount || 0) + (res.stats?.spamCount || 0);
      if (!res.subjects.length) {
        const extra = filteredTotal > 0 ? ` Filtrei ${filteredTotal} anúncio(s)/spam(s).` : "";
        return { status: "ok", reply: `Você não tem e-mails importantes ou notícias relevantes não lidas.${extra}` };
      }
      const formatted = res.subjects.slice(0, 5).map((subj, idx) => {
        const cleanSubj = sanitizeUntrustedEmailText(subj, { maxChars: 140 });
        if (cleanSubj.suspicious) {
          ctx.db?.logAudit?.("email_prompt_injection_isolated", { sender: res.senders?.[idx] || "" });
        }
        const sender = res.senders?.[idx];
        return sender ? `de ${sender}: ${cleanSubj.text}` : cleanSubj.text;
      });
      const filterNote = filteredTotal > 0 ? ` (filtrei ${filteredTotal} anúncio(s)/spam(s))` : "";
      return { status: "ok", reply: `Os ${formatted.length} principais e-mails e notícias importantes${filterNote}: ${formatted.join("; ")}.` };
    }
    return { status: "ok", reply: `Você tem ${res.unreadCount} e-mails novos.` };
  },
};
