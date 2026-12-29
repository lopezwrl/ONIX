import { resetBriefingCache } from "../src/briefing.js";
import {
  createCalendarEvent,
  createReminderTask,
  listTodayEvents,
  listUpcomingEvents,
} from "../src/integrations/google_calendar.js";
import { normalizeText } from "../src/security.js";

function parseLocalEventWindow(dateText = "", timeText = "", now = new Date()) {
  const combined = normalizeText(`${dateText} ${timeText}`);
  const target = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 9, 0, 0, 0);
  let dayLabel = "hoje";

  if (/\bdepois\s+de\s+amanha\b/.test(combined)) {
    target.setDate(target.getDate() + 2);
    dayLabel = "depois de amanhã";
  } else if (/\bamanha\b/.test(combined)) {
    target.setDate(target.getDate() + 1);
    dayLabel = "amanhã";
  }

  const timeMatch = combined.match(/(?:as\s+)?(\d{1,2})\s*(?::|h|horas?)\s*(\d{2})?/);
  if (timeMatch) {
    const h = Number(timeMatch[1]);
    const m = Number(timeMatch[2] || 0);
    if (h >= 0 && h <= 23 && m >= 0 && m <= 59) {
      target.setHours(h, m, 0, 0);
      dayLabel = `${dayLabel} às ${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}`;
    }
  } else if (dayLabel === "hoje" && target.getTime() <= now.getTime()) {
    target.setHours(Math.min(23, now.getHours() + 1), 0, 0, 0);
  }

  const end = new Date(target.getTime() + 60 * 60 * 1000);
  return {
    startIso: target.toISOString(),
    endIso: end.toISOString(),
    whenLabel: dayLabel,
  };
}

function extractEventTitle(rawTranscript) {
  return String(rawTranscript || "")
    .replace(/^(?:oi\s+|ol[aá]\s+)?(?:[ôo]nix|ônibus|unix|computador|assistente)?[,.\s]*/i, "")
    .replace(/\b(?:por\s+favor|pra\s+mim|para\s+mim)\b/gi, " ")
    .replace(/\b(?:marcar|marca|agendar|agenda|colocar|coloca|adicionar|adiciona|criar|cria|cancelar|cancela|desmarcar|desmarca|remover|remove)\b/gi, " ")
    .replace(/\b(?:um\s+|o\s+|a\s+)?(?:compromisso|evento|reuni[aã]o|lembrete)\b/gi, " ")
    .replace(/\b(?:com\s+o\s+nome(?:\s+de)?|chamado(?:\s+de)?|intitulado|sobre)\b/gi, " ")
    .replace(/\b(?:na\s+agenda|na\s+minha\s+agenda|no\s+calend[aá]rio|da\s+agenda|da\s+minha\s+agenda)\b/gi, " ")
    .replace(/\b(?:para|pra|pro|em|no|na)\s+(?:hoje|amanh[aã]|depois de amanh[aã]|domingo|segunda(?:-feira)?|ter[çc]a(?:-feira)?|quarta(?:-feira)?|quinta(?:-feira)?|sexta(?:-feira)?|s[aá]bado)\b/gi, " ")
    .replace(/\b(?:[àa]s\s+)?\d{1,2}\s*(?:h|:|horas?)\s*\d{0,2}\b/gi, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export default {
  name: "calendar",
  description: "Consulta, marca e cancela compromissos (Google Agenda ou agenda local criptografada) e cria lembretes.",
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
    "cancelar compromisso",
    "desmarcar compromisso",
    "remover compromisso",
    "criar lembrete",
    "me lembra de",
    "me lembrar de",
  ],
  risk: "medium",
  parametersSchema: {
    type: "object",
    additionalProperties: false,
    properties: {
      mode: { type: "string", enum: ["list", "upcoming", "remind", "create", "cancel"] },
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
    const isCancel =
      args?.mode === "cancel" ||
      (!args?.mode && /\b(cancelar|cancela|desmarcar|desmarca|remover|remove)\b/.test(norm) && /\b(compromisso|evento|reuniao|agenda)\b/.test(norm));

    if (isCancel) {
      const targetQuery =
        String(args?.query || args?.title || "").trim() || extractEventTitle(ctx.rawTranscript);
      const localEvents =
        typeof ctx.db?.listScheduledEvents === "function"
          ? ctx.db.listScheduledEvents(targetQuery, 15)
          : [];
      if (!localEvents.length) {
        return {
          status: "ok",
          reply: targetQuery
            ? `Não encontrei nenhum compromisso local com "${targetQuery}" para cancelar.`
            : "Não há compromissos locais para cancelar.",
        };
      }
      const picked = localEvents[0];
      ctx.db.deleteScheduledEventById?.(picked.id);
      resetBriefingCache();
      return {
        status: "ok",
        cancelledEvent: picked,
        undo: {
          type: "event_restore",
          payload: { event: picked },
        },
        reply: `Compromisso "${picked.summary}" removido da agenda local.`,
      };
    }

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

      if (process.env.GOOGLE_CALENDAR_OAUTH_TOKEN) {
        const res = await createCalendarEvent({
          summary,
          dateText,
          timeText,
          egressLogger: ctx.egressLogger,
          fetchFn: ctx.fetchFn,
        });
        if (res?.status === "ok") {
          let localEventId = null;
          if (res.event && typeof ctx.db?.addScheduledEvent === "function") {
            localEventId = ctx.db.addScheduledEvent(res.event);
          }
          resetBriefingCache();
          return {
            ...res,
            ...(localEventId
              ? { undo: { type: "event_add", payload: { eventId: localEventId, summary } } }
              : {}),
          };
        }
        return res;
      }

      // Encrypted local SQLCipher fallback when Google Calendar OAuth is not connected
      const win = parseLocalEventWindow(dateText, timeText);
      const eventId = ctx.db?.addScheduledEvent?.({
        summary,
        startIso: win.startIso,
        endIso: win.endIso,
        whenLabel: win.whenLabel,
        googleEventId: "",
      });
      resetBriefingCache();
      return {
        status: "ok",
        localOnly: true,
        event: { id: eventId, summary, ...win },
        undo: { type: "event_add", payload: { eventId, summary } },
        reply: `Compromisso "${summary}" salvo na agenda local criptografada (${win.whenLabel}).`,
      };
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
      if (!process.env.GOOGLE_CALENDAR_OAUTH_TOKEN) {
        if (!localEvents.length) {
          return {
            status: "ok",
            localOnly: true,
            events: [],
            reply: cleanedQuery
              ? `Não encontrei compromissos locais sobre "${cleanedQuery}".`
              : "Sua agenda local não tem compromissos marcados.",
          };
        }
        const formatted = localEvents
          .slice(0, 5)
          .map((e) => `${e.summary}${e.when_label ? ` (${e.when_label})` : ""}`)
          .join("; ");
        return {
          status: "ok",
          localOnly: true,
          events: localEvents,
          reply: `Seus compromissos na agenda local: ${formatted}.`,
        };
      }
      return listUpcomingEvents({
        query: cleanedQuery,
        localEvents,
        egressLogger: ctx.egressLogger,
        fetchFn: ctx.fetchFn,
      });
    }

    if (!process.env.GOOGLE_CALENDAR_OAUTH_TOKEN) {
      const todayKey = new Date().toISOString().slice(0, 10);
      const localToday = (ctx.db?.listScheduledEvents?.("", 20) || []).filter((e) =>
        String(e.start_iso || "").startsWith(todayKey)
      );
      if (!localToday.length) {
        return { status: "ok", localOnly: true, events: [], reply: "Você não tem compromissos locais marcados para hoje." };
      }
      return {
        status: "ok",
        localOnly: true,
        events: localToday,
        reply: `Sua agenda local de hoje: ${localToday.map((e) => e.summary).join("; ")}.`,
      };
    }

    return listTodayEvents({
      egressLogger: ctx.egressLogger,
      fetchFn: ctx.fetchFn,
    });
  },
};
