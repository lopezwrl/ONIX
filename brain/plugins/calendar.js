import { createReminderTask, listTodayEvents } from "../src/integrations/google_calendar.js";

export default {
  name: "calendar",
  description: "Consulta compromissos de hoje e cria lembretes sincronizados com o celular (Google Agenda/Tarefas).",
  phrases: [
    "minha agenda de hoje",
    "compromissos de hoje",
    "criar lembrete",
    "me lembra de",
    "me lembrar de",
  ],
  risk: "medium",
  parametersSchema: {
    type: "object",
    additionalProperties: false,
    properties: {
      mode: { type: "string", enum: ["list", "remind"] },
      title: { type: "string", maxLength: 200 },
    },
  },
  async execute(args, ctx) {
    if (!ctx.isIntegrationEnabled("calendar")) {
      return { status: "disabled", reply: "A integração de agenda/lembretes está desligada no menu." };
    }
    const norm = (ctx.transcript || "").toLowerCase();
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
      return createReminderTask({
        title,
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
