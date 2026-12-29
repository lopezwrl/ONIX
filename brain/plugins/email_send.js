import { sendEmailOAuth } from "../src/integrations/email_oauth.js";

export default {
  name: "email_send",
  description: "Envia e-mail via OAuth 2.0 (risco alto, desativado por padrão).",
  phrases: ["enviar email", "enviar e-mail", "mandar email"],
  risk: "high",
  confirmationMessage(args) {
    const to = String(args?.to || "destinatário não informado").trim();
    const subj = String(args?.subject || "sem assunto").trim();
    return `Confirma enviar e-mail para ${to} com assunto "${subj}"? Diga sim ou não.`;
  },
  parametersSchema: {
    type: "object",
    additionalProperties: false,
    required: ["to", "subject", "body"],
    properties: {
      to: { type: "string", minLength: 3, maxLength: 160 },
      subject: { type: "string", minLength: 1, maxLength: 160 },
      body: { type: "string", minLength: 1, maxLength: 2000 },
    },
  },
  async execute(args, ctx) {
    if (!ctx.isIntegrationEnabled("email") || !ctx.config?.integrations?.email?.allow_send) {
      return {
        status: "disabled",
        reply: "Envio de e-mail está desativado nas configurações de segurança.",
      };
    }
    if (ctx.dryRun) {
      return { status: "ok", reply: `Enviaria e-mail para ${args.to}.` };
    }
    return sendEmailOAuth({
      to: args.to,
      subject: args.subject,
      bodyText: args.body,
      egressLogger: ctx.egressLogger,
      fetchFn: ctx.fetchFn,
    });
  },
};
