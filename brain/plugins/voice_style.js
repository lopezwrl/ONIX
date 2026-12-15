const SPEED_PROFILES = {
  slower: {
    controlAction: "tts_speed_slow",
    reply: "Certo, vou falar mais devagar e de forma mais pausada agora.",
  },
  very_slow: {
    controlAction: "tts_speed_very_slow",
    reply: "Tudo bem, vou falar bem devagar e com bastante calma.",
  },
  normal: {
    controlAction: "tts_speed_normal",
    reply: "Voltando ao meu ritmo normal de fala.",
  },
  faster: {
    controlAction: "tts_speed_fast",
    reply: "Certo, vou falar um pouco mais rápido.",
  },
};

export default {
  name: "voice_style",
  description: "Ajusta a velocidade e o ritmo da fala do Ônix (mais devagar, pausadamente, normal ou mais rápido).",
  phrases: [
    "fale mais devagar",
    "fala mais devagar",
    "fale mais lento",
    "fala mais lento",
    "fale mais pausadamente",
    "fala mais pausadamente",
    "fale mais pausado",
    "fale bem devagar",
    "fale mais rapido",
    "fala mais rapido",
    "fale normal",
    "velocidade normal",
    "ritmo normal",
  ],
  risk: "low",
  parametersSchema: {
    type: "object",
    additionalProperties: false,
    properties: {
      mode: { type: "string", enum: ["slower", "very_slow", "normal", "faster"] },
    },
  },
  async execute(args, ctx) {
    const norm = (ctx.transcript || "").toLowerCase();
    let mode = args?.mode;
    if (!mode) {
      if (norm.includes("bem devagar") || norm.includes("muito devagar") || norm.includes("muito lento")) {
        mode = "very_slow";
      } else if (norm.includes("devagar") || norm.includes("lento") || norm.includes("pausad")) {
        mode = "slower";
      } else if (norm.includes("rapido")) {
        mode = "faster";
      } else {
        mode = "normal";
      }
    }
    const profile = SPEED_PROFILES[mode] || SPEED_PROFILES.normal;
    return {
      status: "ok",
      controlAction: profile.controlAction,
      reply: profile.reply,
    };
  },
};
