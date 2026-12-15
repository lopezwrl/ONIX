const PT_UNIT_SECONDS = {
  segundo: 1,
  segundos: 1,
  minuto: 60,
  minutos: 60,
  hora: 3600,
  horas: 3600,
};

const PT_WORDS = {
  um: 1, uma: 1, dois: 2, duas: 2, tres: 3, quatro: 4, cinco: 5,
  seis: 6, sete: 7, oito: 8, nove: 9, dez: 10, quinze: 15, vinte: 20, trinta: 30, quarenta: 40,
};

export function parseTimerDurationSec(text) {
  const norm = String(text || "")
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "");
  const m = norm.match(/\b(\d+|um|uma|dois|duas|tres|quatro|cinco|seis|sete|oito|nove|dez|quinze|vinte|trinta|quarenta)\s+(segundos?|minutos?|horas?)\b/);
  if (!m) return null;
  const num = /^\d+$/.test(m[1]) ? Number(m[1]) : PT_WORDS[m[1]];
  const mult = PT_UNIT_SECONDS[m[2]];
  if (!num || !mult) return null;
  return { seconds: num * mult, label: `${num} ${m[2]}` };
}

export default {
  name: "timer",
  description: "Cria, consulta ou cancela timers e lembretes rápidos por voz.",
  phrases: [
    "marcar timer",
    "marcar um timer",
    "marcon time",
    "criar timer",
    "definir timer",
    "timer de",
    "me avisa em",
    "me avisar em",
    "alarme de",
    "cancelar timer",
    "quanto tempo falta",
    "modo foco",
    "iniciar modo foco",
    "iniciar pomodoro",
    "pomodoro",
  ],
  risk: "low",
  parametersSchema: {
    type: "object",
    additionalProperties: false,
    properties: {
      mode: { type: "string", enum: ["start", "status", "cancel"] },
      seconds: { type: "integer", minimum: 1, maximum: 86400 },
    },
  },
  async execute(args, ctx) {
    const norm = (ctx.transcript || "").toLowerCase();
    if (args?.mode === "cancel" || norm.includes("cancelar")) {
      ctx.cancelTimers();
      return { status: "ok", reply: "Timers cancelados." };
    }
    if (args?.mode === "status" || norm.includes("quanto tempo falta")) {
      const rem = ctx.getNextTimerRemainingSec();
      if (rem === null) return { status: "ok", reply: "Nenhum timer ativo no momento." };
      return { status: "ok", reply: `Faltam ${rem} segundos no seu timer.` };
    }

    let parsed = args?.seconds
      ? { seconds: Number(args.seconds), label: `${args.seconds} segundos` }
      : parseTimerDurationSec(ctx.rawTranscript || norm);

    if (!parsed && (norm.includes("pomodoro") || norm.includes("modo foco"))) {
      parsed = { seconds: 1500, label: "25 minutos (foco)" };
    }

    if (!parsed || parsed.seconds <= 0) {
      return { status: "error", reply: "Diga a duração do timer, por exemplo: timer de 10 segundos." };
    }
    ctx.scheduleTimer(parsed.seconds, parsed.label);
    return { status: "ok", reply: `Timer marcado para ${parsed.label}.` };
  },
};
