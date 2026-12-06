import fs from "node:fs";
import path from "node:path";

export default {
  name: "history_query",
  description: "Consulta comandos de hoje/ontem ou exporta o histórico local.",
  phrases: [
    "o que eu pedi hoje",
    "o que voce executou ontem",
    "o que voce fez ontem",
    "exportar historico",
  ],
  risk: "low",
  parametersSchema: {
    type: "object",
    additionalProperties: false,
    properties: {
      scope: { type: "string", enum: ["today", "yesterday", "export"] },
    },
  },
  async execute(args, ctx) {
    const norm = (ctx.transcript || "").toLowerCase();
    if (args?.scope === "export" || norm.includes("exportar")) {
      const data = ctx.db.exportAll();
      const exportPath = path.resolve(ctx.rootDir, "data", `history_export_${Date.now()}.json`);
      fs.mkdirSync(path.dirname(exportPath), { recursive: true });
      fs.writeFileSync(exportPath, JSON.stringify(data, null, 2), "utf8");
      return { status: "ok", reply: `Histórico exportado para ${path.basename(exportPath)}.` };
    }

    const isYesterday = args?.scope === "yesterday" || norm.includes("ontem");
    const rows = ctx.db.queryHistoryByDay(isYesterday ? -1 : 0, 10);
    if (!rows.length) {
      return {
        status: "ok",
        reply: isYesterday ? "Não encontrei execuções ontem." : "Você ainda não pediu nada hoje.",
      };
    }
    const items = rows.map((r) => `"${r.transcript}" (${r.action_name || "sem ação"})`);
    const prefix = isYesterday ? "Ontem registrei" : "Hoje você pediu";
    return { status: "ok", reply: `${prefix}: ${items.join("; ")}.` };
  },
};
