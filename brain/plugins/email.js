import { fetchUnreadSummary } from "../src/integrations/email_oauth.js";

export default {
  name: "email_read",
  description: "Lê contagem e assuntos de e-mails via OAuth 2.0 oficial (somente leitura).",
  phrases: [
    "quantos emails novos tenho",
    "quantos e-mails novos tenho",
    "leia o assunto dos ultimos emails",
    "leia o assunto dos ultimos e-mails",
    "desconectar email",
    "desligar email",
  ],
  risk: "medium",
  parametersSchema: {
    type: "object",
    additionalProperties: false,
    properties: {
      mode: { type: "string", enum: ["count", "subjects", "disconnect"] },
    },
  },
  async execute(args, ctx) {
    const norm = (ctx.transcript || "").toLowerCase();
    if (args?.mode === "disconnect" || norm.includes("desconectar") || norm.includes("desligar")) {
      ctx.setIntegrationEnabled("email", false);
      return { status: "ok", reply: "Integração de e-mail desligada." };
    }

    if (!ctx.isIntegrationEnabled("email")) {
      return { status: "disabled", reply: "A integração de e-mail está desligada." };
    }

    const res = await fetchUnreadSummary({
      provider: ctx.config?.integrations?.email?.provider || "gmail",
      egressLogger: ctx.egressLogger,
      fetchFn: ctx.fetchFn,
    });
    if (res.status !== "ok") return res;

    if (args?.mode === "subjects" || norm.includes("assunto")) {
      if (!res.subjects.length) {
        return { status: "ok", reply: "Você não tem e-mails não lidos." };
      }
      return { status: "ok", reply: `Assuntos recentes: ${res.subjects.join("; ")}.` };
    }
    return { status: "ok", reply: `Você tem ${res.unreadCount} e-mails novos.` };
  },
};
