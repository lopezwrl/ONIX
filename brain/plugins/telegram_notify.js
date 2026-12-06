export default {
  name: "telegram_notify",
  description: "Envia uma notificação ou mensagem para o celular do usuário via Telegram.",
  phrases: [
    "avisar no celular",
    "mandar mensagem pro meu celular",
    "enviar para meu celular",
  ],
  risk: "medium",
  parametersSchema: {
    type: "object",
    additionalProperties: false,
    properties: {
      message: { type: "string", minLength: 1, maxLength: 500 },
    },
  },
  async execute(args, ctx) {
    if (!ctx.isIntegrationEnabled("telegram")) {
      return { status: "disabled", reply: "A integração com o Telegram está desligada no menu." };
    }
    if (!ctx.telegramBot || !ctx.telegramBot.isConfigured) {
      return {
        status: "error",
        reply: "Telegram não configurado. Cadastre o token e o chat ID no cofre.",
      };
    }
    const text =
      String(args?.message || "").trim() ||
      String(ctx.rawTranscript || "")
        .replace(/.*?(avisar no celular|mandar mensagem pro meu celular|enviar para meu celular)\s*/i, "")
        .trim() ||
      "Notificação do Ônix no seu computador.";

    if (ctx.dryRun) {
      return { status: "ok", reply: `Enviaria para o seu celular: ${text}` };
    }
    const res = await ctx.telegramBot.sendMessage(ctx.telegramBot.allowedChatId, `Ônix: ${text}`);
    if (res.status !== "ok") return res;
    return { status: "ok", reply: "Mensagem enviada para o seu celular." };
  },
};
