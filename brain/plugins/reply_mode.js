function normalize(t) {
  return String(t || "")
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "");
}

const CHAT_ONLY_RE =
  /(so\s+(responde|responder|responda|escreve|escreva|fala|fale)?\s*(pelo|no)\s*chat|responde\s+so\s+(pelo|no)\s*chat|responda\s+so\s+(pelo|no)\s*chat|responder\s+so\s+(pelo|no)\s*chat|so\s+no\s+chat|so\s+pelo\s+chat|modo\s+silencioso|nao\s+fala\s+so\s+escreve)/;

const VOICE_ON_RE =
  /(pode\s+falar|voltar?\s+a\s+falar|responde[r]?\s+falando|responda\s+falando|ativar\s+voz|sair\s+do\s+modo\s+silencioso|desativar\s+modo\s+silencioso|falar\s+de\s+novo)/;

export default {
  name: "reply_mode",
  description: "Alterna entre responder falando (padrão) e responder somente em texto no chat quando o usuário pedir explicitamente.",
  risk: "low",
  parametersSchema: {
    type: "object",
    additionalProperties: false,
    properties: {
      mode: { type: "string", enum: ["chat_only", "voice"] },
    },
  },
  phrases: [
    "so responder pelo chat",
    "responde so pelo chat",
    "responda so pelo chat",
    "responder so no chat",
    "responde so no chat",
    "responda so no chat",
    "so no chat",
    "so pelo chat",
    "modo silencioso",
    "nao fala so escreve",
    "pode falar de novo",
    "pode falar onix",
    "voltar a falar",
    "responder falando",
    "responde falando",
    "responda falando",
    "ativar voz",
    "sair do modo silencioso",
  ],
  async execute(args, ctx) {
    const raw = normalize(ctx.rawTranscript || "");

    if (VOICE_ON_RE.test(raw) || args?.mode === "voice") {
      return {
        status: "ok",
        controlAction: "reply_voice_on",
        reply: "Combinado! Voltei a responder falando normalmente.",
      };
    }

    if (CHAT_ONLY_RE.test(raw) || args?.mode === "chat_only") {
      return {
        status: "ok",
        controlAction: "reply_chat_only",
        reply: "Combinado! A partir de agora vou responder só pelo chat, sem falar.",
      };
    }

    return {
      status: "ok",
      reply: "Se não estiver ouvindo minha voz, verifique o volume do computador e se o modelo de voz Piper foi baixado (scripts/download_models.py).",
    };
  },
};
