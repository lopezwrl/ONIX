function normalize(t) {
  return String(t || "")
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "");
}

export default {
  name: "offline_mode",
  description: "Ativa, desativa ou consulta o modo 100% offline para comandos básicos (sem envio ao Gemini).",
  risk: "low",
  phrases: [
    "ativar modo offline",
    "ligar modo offline",
    "modo offline",
    "desativar modo offline",
    "desligar modo offline",
    "sair do modo offline",
    "modo online",
    "status do modo offline",
  ],
  async execute(args, ctx) {
    const raw = normalize(ctx.rawTranscript || args.mode || "");
    ctx.config.privacy = ctx.config.privacy || {};

    if (raw.includes("status")) {
      const active = Boolean(ctx.config.privacy.offline_only);
      return {
        status: "ok",
        offlineOnly: active,
        reply: active
          ? "O modo offline está ativo: apenas comandos locais rodam e nada é enviado ao Gemini."
          : "O modo offline está desativado: comandos locais e integrações online estão liberados.",
      };
    }

    const disable =
      args.enabled === false ||
      raw.includes("desativar") ||
      raw.includes("desligar") ||
      raw.includes("sair do modo offline") ||
      raw.includes("modo online");

    ctx.config.privacy.offline_only = !disable;
    return {
      status: "ok",
      offlineOnly: !disable,
      reply: disable
        ? "Modo offline desativado. Integrações online liberadas novamente."
        : "Modo offline ativado. Agora apenas comandos locais funcionam e nada é enviado à nuvem.",
    };
  },
};
