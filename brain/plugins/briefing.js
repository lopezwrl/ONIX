import { buildDailyBriefing } from "../src/briefing.js";

export default {
  name: "briefing",
  description: "Resume tarefas, agenda Google, anotações locais, timers e e-mails recebidos sob demanda.",
  phrases: [
    "oi onix o que temos para hoje",
    "o que temos para hoje",
    "o que temos pra hoje",
    "o que tem para hoje",
    "o que tem pra hoje",
    "resumo do meu dia",
    "resumo do dia",
    "como esta meu dia",
    "briefing do dia",
    "tarefas de hoje",
    "quais sao as tarefas de hoje",
    "quais mensagens chegaram",
    "novidades de hoje",
    "me atualiza de tudo",
  ],
  risk: "low",
  parametersSchema: {
    type: "object",
    additionalProperties: false,
    properties: {},
  },
  async execute(_args, ctx) {
    const reply = await buildDailyBriefing({
      config: ctx.config,
      db: ctx.db,
      getNextTimerRemainingSec: ctx.getNextTimerRemainingSec,
      isIntegrationEnabled: ctx.isIntegrationEnabled,
      egressLogger: ctx.egressLogger,
      fetchFn: ctx.fetchFn,
      includeOnline: !ctx.dryRun,
    });
    return { status: "ok", reply };
  },
};
