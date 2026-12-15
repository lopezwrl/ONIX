import { resetBriefingCache } from "../src/briefing.js";
import {
  createCalendarEvent,
  createReminderTask,
  listTodayEvents,
  listUpcomingEvents,
} from "../src/integrations/google_calendar.js";

function extractEventTitle(rawTranscript) {
  return String(rawTranscript || "")
    .replace(/^(?:oi\s+|ol[aá]\s+)?(?:[ôo]nix|ônibus|unix|computador|assistente)?[,.\s]*/i, "")
    .replace(/\b(?:por\s+favor|pra\s+mim|para\s+mim)\b/gi, " ")
    .replace(/\b(?:marcar|marca|agendar|agenda|colocar|coloca|adicionar|adiciona|criar|cria)\b/gi, " ")
    .replace(/\b(?:um\s+)?(?:compromisso|evento|reuni[aã]o|lembrete)\b/gi, " ")
    .replace(/\b(?:com\s+o\s+nome(?:\s+de)?|chamado(?:\s+de)?|intitulado|sobre)\b/gi, " ")
    .replace(/\b(?:na\s+agenda|na\s+minha\s+agenda|no\s+calend[aá]rio)\b/gi, " ")
    .replace(/\b(?:para|pra|pro|em|no|na)\s+(?:hoje|amanh[aã]|depois de amanh[aã]|domingo|segunda(?:-feira)?|ter[çc]a(?:-feira)?|quarta(?:-feira)?|quinta(?:-feira)?|sexta(?:-feira)?|s[aá]bado)\b/gi, " ")
    .replace(/\b(?:[àa]s\s+)?\d{1,2}\s*(?:h|:|horas?)\s*\d{0,2}\b/gi, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export default {
  name: "calendar",
  description: "Consulta compromissos, marca eventos com data/horário na Google Agenda e cria lembretes.",
  phrases: [
    "minha agenda de hoje",
    "compromissos de hoje",
    "proximos compromissos",
    "proxima agenda",
    "minha agenda",
    "falta quantos dias",
    "quantos dias faltam",
    "marcar na agenda",
    "marcar compromisso",
    "marcar um compromisso",
    "agendar compromisso",
    "colocar na agenda",
    "criar lembrete",
    "me lembra de",
    "me lembrar de",
  ],
  risk: "medium",
  parametersSchema: {
    type: "object",
    additionalProperties: false,
    properties: {
      mode: { type: "string", enum: ["list", "upcoming", "remind", "create"] },
      title: { type: "string", maxLength: 200 },
      dateText: { type: "string", maxLength: 80 },
      timeText: { type: "string", maxLength: 40 },
      query: { type: "string", maxLength: 120 },
    },
  },
  async execute(args, ctx) {
    if (!ctx.isIntegrationEnabled("calendar")) {
      return { status: "disabled", reply: "A integração de agenda/lembretes está desligada no menu." };
    }
    const norm = (ctx.transcript || "").toLowerCase();
    const hasCreateVerb =
      /\b(marcar|marca|agendar|agende|colocar|coloca|adicionar|adiciona|criar|cria)\b/.test(norm) ||
      /^(?:onix\s+)?agenda\b/.test(norm);
    const isQuestionQuery = /\b(tem algum|quais|qual|confira|consultar|ver|mostrar|quantos|existe)\b/.test(norm);
    const isCreate =
      args?.mode === "create" ||
      (!args?.mode &&
        !isQuestionQuery &&
        hasCreateVerb &&
        /\b(agenda|compromisso|evento|reuniao|sabado|domingo|segunda|terca|quarta|quinta|sexta|amanha|hoje|dia)\b/.test(norm));

    if (isCreate) {
      const summary = String(args?.title || "").trim() || extractEventTitle(ctx.rawTranscript) || "Compromisso";
      const dateText = String(args?.dateText || "").trim() || String(ctx.rawTranscript || "");
      const timeText = String(args?.timeText || "").trim();
      const res = await createCalendarEvent({
        summary,
        dateText,
        timeText,
        egressLogger: ctx.egressLogger,
        fetchFn: ctx.fetchFn,
      });
      if (res?.status === "ok") {
        if (res.event && typeof ctx.db?.addScheduledEvent === "function") {
          ctx.db.addScheduledEvent(res.event);
        }
        resetBriefingCache();
      }
      return res;
    }

    const isRemind =
      args?.mode === "remind" ||
      norm.includes("lembrete") ||
      norm.includes("lembrar") ||
      norm.includes("lembra");

    if (isRemind) {
      const title =
        String(args?.title || "").trim() ||
        String(ctx.rawTranscript || "")
          .replace(/.*?(criar lembrete|me lembrar de|me lembra de)\s*/i, "")
          .trim();
      const res = await createReminderTask({
        title,
        egressLogger: ctx.egressLogger,
        fetchFn: ctx.fetchFn,
      });
      if (res?.status === "ok") resetBriefingCache();
      return res;
    }

    const isUpcoming =
      args?.mode === "upcoming" ||
      Boolean(args?.query) ||
      norm.includes("quantos dias") ||
      norm.includes("proxim") ||
      !norm.includes("hoje");

    if (isUpcoming) {
      let q = String(args?.query || "").trim();
      if (!q) {
        const raw = String(ctx.rawTranscript || "")
          .replace(/^(?:oi\s+|ol[aá]\s+)?(?:[ôo]nix|ônibus|unix|computador|assistente)?[,.\s]*/i, "")
          .replace(/[?.!]+$/g, "")
          .trim();
        const countdownMatch = raw.match(/(?:quantos dias(?:\s+faltam?)?\s+(?:para|pro|pra)|falta[m]?\s+(?:quanto|quantos dias)\s+(?:para|pro|pra))\s+(.+)/i);
        const topicMatch = raw.match(/(?:com\s+o\s+nome(?:\s+de)?|sobre|chamado(?:\s+de)?)\s+([a-zA-ZÀ-ÿ0-9_-]+)/i);
        q = countdownMatch ? countdownMatch[1].trim() : topicMatch ? topicMatch[1].trim() : "";
      }
      const cleanedQuery = /^(?:minha agenda|meus compromissos|compromissos|proximos compromissos|proxima agenda|agenda|por favor)$/i.test(q)
        ? ""
        : q;
      const localEvents =
        typeof ctx.db?.listScheduledEvents === "function"
          ? ctx.db.listScheduledEvents(cleanedQuery, 15)
          : [];
      return listUpcomingEvents({
        query: cleanedQuery,
        localEvents,
        egressLogger: ctx.egressLogger,
        fetchFn: ctx.fetchFn,
      });
    }

    return listTodayEvents({
      egressLogger: ctx.egressLogger,
      fetchFn: ctx.fetchFn,
    });
  },
};
