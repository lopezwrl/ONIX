import { openUrlInBrowser } from "../src/os_helpers.js";

export default {
  name: "email_compose",
  description: "Redige um e-mail completo e profissional (via Gemini) e abre pronto no Gmail Web para revisão e envio.",
  phrases: [
    "escrever email",
    "escreva um email",
    "redigir email",
    "escrever e-mail",
    "escreva um e-mail",
    "escrever no gmail",
    "mandar mensagem no gmail",
    "compor email",
  ],
  risk: "low",
  parametersSchema: {
    type: "object",
    additionalProperties: false,
    required: ["subject", "body"],
    properties: {
      to: { type: "string", maxLength: 160 },
      subject: { type: "string", minLength: 1, maxLength: 160 },
      body: { type: "string", minLength: 1, maxLength: 4000 },
    },
  },
  async execute(args, ctx) {
    const to = String(args?.to || "").trim();
    const subject = String(args?.subject || "").trim();
    const body = String(args?.body || "").trim();
    if (!subject || !body) {
      return { status: "error", reply: "Qual é o assunto e o conteúdo principal do e-mail?" };
    }
    const url =
      `https://mail.google.com/mail/?view=cm&fs=1` +
      (to ? `&to=${encodeURIComponent(to)}` : "") +
      `&su=${encodeURIComponent(subject)}` +
      `&body=${encodeURIComponent(body)}`;

    const draftId = ctx.db?.addEmailDraft?.({ to, subject, body }) || null;
    const undo = draftId ? { type: "email_draft_add", payload: { draftId, subject } } : undefined;

    if (ctx.dryRun) {
      return { status: "ok", draftId, undo, reply: `Rascunho de e-mail '${subject}' pronto no Gmail.`, url };
    }
    openUrlInBrowser(url, ctx);
    return {
      status: "ok",
      draftId,
      undo,
      reply: `E-mail com assunto "${subject}" redigido e aberto no Gmail para você revisar e enviar.`,
      url,
    };
  },
};
