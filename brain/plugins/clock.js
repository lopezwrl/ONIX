export default {
  name: "clock",
  description: "Informa a hora ou a data atual offline.",
  phrases: ["que horas sao", "qual a hora", "que dia e hoje", "qual a data"],
  risk: "low",
  parametersSchema: {
    type: "object",
    additionalProperties: false,
    properties: {
      mode: { type: "string", enum: ["time", "date"] },
    },
  },
  async execute(args, ctx) {
    const norm = (ctx.transcript || "").toLowerCase();
    const isDate = args?.mode === "date" || norm.includes("dia") || norm.includes("data");
    const now = new Date();
    if (isDate) {
      const formatted = now.toLocaleDateString("pt-BR", {
        weekday: "long",
        day: "numeric",
        month: "long",
        year: "numeric",
      });
      return { status: "ok", reply: `Hoje é ${formatted}.` };
    }
    const hh = String(now.getHours()).padStart(2, "0");
    const mm = String(now.getMinutes()).padStart(2, "0");
    return { status: "ok", reply: `Agora são ${hh} horas e ${mm} minutos.` };
  },
};
