import { normalizeText } from "../src/security.js";

function extractTimePair(raw) {
  const m = String(raw || "").match(
    /(\d{1,2})(?::(\d{2})|\s*h(?:oras?)?)?\s*(?:as|às|a|ate|até|-)\s*(\d{1,2})(?::(\d{2})|\s*h(?:oras?)?)?/i
  );
  if (!m) return null;
  const h1 = Number(m[1]);
  const min1 = Number(m[2] ?? 0);
  const h2 = Number(m[3]);
  const min2 = Number(m[4] ?? 0);
  if (h1 > 23 || h2 > 23 || min1 > 59 || min2 > 59) return null;
  return [
    `${String(h1).padStart(2, "0")}:${String(min1).padStart(2, "0")}`,
    `${String(h2).padStart(2, "0")}:${String(min2).padStart(2, "0")}`,
  ];
}

function extractSingleTime(raw) {
  const m = String(raw || "").match(/(?:as|às)\s*(\d{1,2})(?::(\d{2})|\s*h(?:oras?)?)?/i);
  if (!m) return null;
  const h = Number(m[1]);
  const min = Number(m[2] ?? 0);
  if (h > 23 || min > 59) return null;
  return `${String(h).padStart(2, "0")}:${String(min).padStart(2, "0")}`;
}

export default {
  name: "proactive_control",
  description:
    "Liga, desliga e configura a proatividade (horário de silêncio, resumo diário e limite de interrupções).",
  phrases: [
    "desligar proatividade",
    "desativar proatividade",
    "parar avisos proativos",
    "nao me interrompa",
    "ligar proatividade",
    "ativar proatividade",
    "voltar avisos proativos",
    "status da proatividade",
    "como esta a proatividade",
    "qual meu horario de silencio",
    "horario de silencio",
    "definir horario de silencio",
    "desligar resumo diario",
    "ligar resumo diario",
    "resumo diario as",
    "limite de interrupcoes",
    "interrupcoes por dia",
    "interrupcoes por hora",
    "maximo de interrupcoes",
  ],
  risk: "low",
  parametersSchema: {
    type: "object",
    additionalProperties: false,
    properties: {
      action: {
        type: "string",
        enum: ["enable", "disable", "status", "set_quiet_hours", "set_daily_summary", "set_limits"],
      },
      quietStart: { type: "string", maxLength: 10 },
      quietEnd: { type: "string", maxLength: 10 },
      dailySummaryEnabled: { type: "boolean" },
      dailySummaryTime: { type: "string", maxLength: 10 },
      maxPerHour: { type: "number" },
      maxPerDay: { type: "number" },
    },
  },

  async execute(args, ctx) {
    const scheduler = ctx.proactiveScheduler;
    if (!scheduler) {
      return { status: "error", reply: "Controlador de proatividade não inicializado." };
    }

    const norm = normalizeText(ctx.transcript || ctx.rawTranscript || "");
    const raw = String(ctx.rawTranscript || "");
    let action = args?.action;

    if (!action) {
      if (/\b(desligar|desativar|parar)\s+(?:a\s+)?(?:proatividade|avisos\s+proativos)\b|\bnao\s+me\s+interrompa\b/.test(norm)) {
        action = "disable";
      } else if (/\b(ligar|ativar|voltar)\s+(?:a\s+)?(?:proatividade|avisos\s+proativos)\b/.test(norm)) {
        action = "enable";
      } else if (/\b(desligar|desativar|ligar|ativar)\s+resumo\s+diario\b|\bresumo\s+diario\s+as\b/.test(norm)) {
        action = "set_daily_summary";
      } else if (/\bhorario\s+de\s+silencio\b/.test(norm) && extractTimePair(raw)) {
        action = "set_quiet_hours";
      } else if (/\b(limite\s+de\s+interrupcoes|interrupcoes\s+por\s+(?:dia|hora)|maximo\s+de\s+interrupcoes)\b/.test(norm)) {
        action = "set_limits";
      } else {
        action = "status";
      }
    }

    if (action === "disable") {
      scheduler.setEnabled(false);
      ctx.setIntegrationEnabled?.("proactivity", false);
      return {
        status: "ok",
        proactivity: scheduler.getStatus(),
        reply: "Proatividade desligada. Não vou enviar avisos automáticos até você reativar.",
      };
    }

    if (action === "enable") {
      scheduler.setEnabled(true);
      ctx.setIntegrationEnabled?.("proactivity", true);
      const st = scheduler.getStatus();
      return {
        status: "ok",
        proactivity: st,
        reply: `Proatividade ativada. Horário de silêncio: ${st.quietHoursStart} às ${st.quietHoursEnd}, limite de ${st.maxPerDay} interrupções por dia.`,
      };
    }

    if (action === "set_quiet_hours") {
      const pair =
        args?.quietStart && args?.quietEnd
          ? [args.quietStart, args.quietEnd]
          : extractTimePair(raw);
      if (!pair || !scheduler.setQuietHours(pair[0], pair[1])) {
        return {
          status: "error",
          reply: "Informe o horário de silêncio, por exemplo: horário de silêncio das 22 às 7.",
        };
      }
      return {
        status: "ok",
        proactivity: scheduler.getStatus(),
        reply: `Horário de silêncio atualizado para ${pair[0]} até ${pair[1]}.`,
      };
    }

    if (action === "set_daily_summary") {
      let enabled = args?.dailySummaryEnabled;
      if (enabled === undefined) {
        if (/\b(desligar|desativar)\b/.test(norm)) enabled = false;
        else enabled = true;
      }
      const time = args?.dailySummaryTime || extractSingleTime(raw) || undefined;
      if (time && !scheduler.setDailySummary({ enabled, time })) {
        return { status: "error", reply: "Horário inválido para o resumo diário." };
      }
      scheduler.setDailySummary({ enabled, ...(time ? { time } : {}) });
      const st = scheduler.getStatus();
      return {
        status: "ok",
        proactivity: st,
        reply: st.dailySummaryEnabled
          ? `Resumo diário automático ativado para às ${st.dailySummaryTime}.`
          : "Resumo diário automático desligado.",
      };
    }

    if (action === "set_limits") {
      const numMatch = norm.match(/\b(\d+)\b/);
      const maxPerDay =
        typeof args?.maxPerDay === "number"
          ? args.maxPerDay
          : numMatch && !/\bpor\s+hora\b/.test(norm)
            ? Number(numMatch[1])
            : undefined;
      const maxPerHour =
        typeof args?.maxPerHour === "number"
          ? args.maxPerHour
          : numMatch && /\bpor\s+hora\b/.test(norm)
            ? Number(numMatch[1])
            : undefined;
      if (maxPerDay === undefined && maxPerHour === undefined) {
        return {
          status: "error",
          reply: "Diga o número máximo, por exemplo: limite de 4 interrupções por dia.",
        };
      }
      const st = scheduler.setLimits({ maxPerHour, maxPerDay });
      return {
        status: "ok",
        proactivity: st,
        reply: `Limites atualizados: até ${st.maxPerHour} interrupções por hora e ${st.maxPerDay} por dia.`,
      };
    }

    const st = scheduler.getStatus();
    const stateLabel = st.enabled ? "ativada" : "desligada";
    const quietLabel =
      st.quietHoursStart && st.quietHoursEnd
        ? `horário de silêncio das ${st.quietHoursStart} às ${st.quietHoursEnd}`
        : "sem horário de silêncio";
    const summaryLabel = st.dailySummaryEnabled
      ? `resumo diário às ${st.dailySummaryTime}`
      : "resumo diário desligado";
    return {
      status: "ok",
      proactivity: st,
      reply: `Proatividade ${stateLabel}; ${quietLabel}; ${summaryLabel}; usadas ${st.interruptionsToday} de ${st.maxPerDay} interrupções hoje.`,
    };
  },
};
