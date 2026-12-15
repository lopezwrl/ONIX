import { openUrlInBrowser } from "../src/os_helpers.js";

const PROVIDER_URLS = {
  gmail: "https://mail.google.com",
  outlook: "https://outlook.live.com",
};

export default {
  name: "open_email",
  description: "Abre o Gmail ou cliente de e-mail configurado no navegador padrão.",
  phrases: [
    "abrir email",
    "abre email",
    "abrir e-mail",
    "abre e-mail",
    "abre o email",
    "abrir o email",
    "abre o e-mail",
    "abrir o e-mail",
    "abrir gmail",
    "abre o gmail",
    "ver meus emails",
    "ver meus e-mails",
    "abrir caixa de entrada",
  ],
  risk: "low",
  parametersSchema: {
    type: "object",
    additionalProperties: false,
    properties: {},
  },
  async execute(_args, ctx) {
    const provider = String(ctx.config?.integrations?.email?.provider || "gmail").toLowerCase();
    const url = PROVIDER_URLS[provider] || PROVIDER_URLS.gmail;
    if (ctx.dryRun) {
      return { status: "ok", reply: `Abriria sua caixa de e-mail (${url}).`, url };
    }
    openUrlInBrowser(url, ctx);
    const label = provider === "outlook" ? "Outlook" : "Gmail";
    return { status: "ok", reply: `Abrindo seu ${label}.`, url };
  },
};
