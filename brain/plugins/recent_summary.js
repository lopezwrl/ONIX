const ACTION_LABELS = {
  clock: "consultei a hora ou data",
  calculator: "fiz um cálculo",
  open_app: "abri um aplicativo",
  open_email: "abri o aplicativo de e-mail",
  open_browser: "abri uma página no navegador",
  open_folder: "abri uma pasta",
  open_terminal: "abri o terminal",
  window_control: "organizei as janelas",
  volume: "ajustei o volume",
  email_read: "verifiquei seus e-mails",
  email_send: "enviei um e-mail",
  tiktok: "consultei sua conta do TikTok",
  gemini_cli: "trabalhei em um projeto com Gemini CLI",
  git_push: "enviei alterações para o GitHub",
  history_query: "consultei o histórico",
  identity: "me apresentei",
  answer: "respondi uma pergunta",
};

export default {
  name: "recent_summary",
  description: "Resume em voz natural as últimas operações realizadas pelo Ônix.",
  phrases: [
    "ultimas atualizacoes",
    "ultimas atualizacoes de tudo",
    "ultimas atualizacoes de tudo que a gente fez",
    "o que a gente fez",
    "resumo das operacoes",
    "resumo de tudo",
  ],
  risk: "low",
  parametersSchema: {
    type: "object",
    additionalProperties: false,
    properties: {
      limit: { type: "integer", minimum: 1, maximum: 20 },
    },
  },
  async execute(args, ctx) {
    const rows = ctx.db.getRecentHistory(Number(args?.limit || 15));
    const meaningful = rows.filter(
      (r) =>
        r.action_name &&
        r.status === "ok" &&
        !["recent_summary", "voice_gate"].includes(r.action_name)
    );

    if (meaningful.length === 0) {
      return {
        status: "ok",
        reply: "Ainda não executamos nenhuma operação registrada recentemente.",
      };
    }

    const descriptions = [];
    for (const row of meaningful) {
      const label = ACTION_LABELS[row.action_name] || `executei ${row.action_name}`;
      const detail = row.transcript ? ` (${row.transcript})` : "";
      const phrase = `${label}${detail}`;
      if (!descriptions.includes(phrase)) {
        descriptions.push(phrase);
      }
      if (descriptions.length >= 6) break;
    }

    return {
      status: "ok",
      reply: `Nas últimas atualizações, nós fizemos o seguinte: ${descriptions.join("; ")}.`,
    };
  },
};
