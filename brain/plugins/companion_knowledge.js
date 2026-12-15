/**
 * Companion Knowledge & Personality Plugin (OVOS-inspired):
 * - Instant Wikipedia PT-BR knowledge lookup (free, no key needed)
 * - Daily curiosity facts & friendly personal check-ins
 */

const DAILY_CURIOSITIES = [
  "O polvo tem três corações e sangue azul por causa do cobre na hemocianina.",
  "Os golfinhos dão nomes uns aos outros usando assobios únicos que lembram assinaturas vocais.",
  "Um dia em Vênus dura mais do que um ano inteiro de Vênus ao redor do Sol.",
  "O som viaja cerca de quatro vezes mais rápido na água do que no ar.",
  "As abelhas conseguem reconhecer rostos humanos combinando padrões visuais simples.",
  "A árvore mais antiga viva conhecida tem quase cinco mil anos e fica na Califórnia.",
  "O cérebro humano consome cerca de vinte por cento de toda a energia do corpo mesmo em repouso.",
];

export default {
  name: "companion_knowledge",
  description: "Pesquisa na Wikipédia em português, curiosidades do dia, estudos (salvar/revisar matérias) e papo amigável.",
  phrases: [
    "me conta uma curiosidade",
    "me conte uma curiosidade",
    "curiosidade do dia",
    "pesquisa na wikipedia",
    "o que a wikipedia diz sobre",
    "como voce esta hoje",
    "vamos conversar",
    "adicionar materia de estudo",
    "salvar tema de estudo",
    "o que eu tenho para estudar",
    "revisar meus estudos",
  ],
  risk: "low",
  parametersSchema: {
    type: "object",
    additionalProperties: false,
    properties: {
      mode: { type: "string", enum: ["wikipedia", "curiosity", "chat", "study_add", "study_review", "study_done"] },
      topic: { type: "string", maxLength: 120 },
      notes: { type: "string", maxLength: 300 },
      studyId: { type: "number" },
    },
  },
  async execute(args, ctx) {
    const norm = (ctx.transcript || "").toLowerCase();
    let mode = args?.mode;
    if (!mode) {
      if (norm.includes("curiosidade")) mode = "curiosity";
      else if (norm.includes("wikipedia") || norm.includes("pesquisa")) mode = "wikipedia";
      else if (norm.includes("revisar") || norm.includes("para estudar")) mode = "study_review";
      else if (norm.includes("estudar") || norm.includes("estudo") || norm.includes("materia")) mode = "study_add";
      else mode = "curiosity";
    }

    if (mode === "study_add") {
      const topic = String(args?.topic || "").trim();
      if (!topic) return { status: "error", reply: "Diga qual tema ou matéria você quer salvar para estudar." };
      const id = ctx.db?.addStudyTopic?.(topic, args?.notes || "");
      return {
        status: "ok",
        studyId: id,
        reply: `Salvei "${topic}" na sua fila de estudos para revisarmos juntas.`,
      };
    }

    if (mode === "study_review") {
      const list = ctx.db?.listStudyTopics?.(5) || [];
      if (!list.length) {
        return { status: "ok", reply: "Sua lista de estudos está vazia. Pode me pedir para salvar qualquer matéria." };
      }
      const next = list[0];
      const names = list.map((s) => `${s.topic} (${s.review_count} revisões)`).join("; ");
      return {
        status: "ok",
        topics: list,
        reply: `Seus próximos temas de estudo: ${names}. Sugiro começarmos revisando "${next.topic}".`,
      };
    }

    if (mode === "study_done") {
      const id = Number(args?.studyId || 0);
      const list = !id && ctx.db?.listStudyTopics ? ctx.db.listStudyTopics(1) : [];
      const targetId = id || list[0]?.id;
      if (targetId && ctx.db?.markStudyReviewed?.(targetId)) {
        return { status: "ok", reply: "Boa! Marquei esse tema de estudo como revisado hoje." };
      }
      return { status: "ok", reply: "Não encontrei um tema pendente para marcar como revisado." };
    }

    if (mode === "curiosity") {
      const idx = new Date().getDate() % DAILY_CURIOSITIES.length;
      return {
        status: "ok",
        reply: `Curiosidade do dia: ${DAILY_CURIOSITIES[idx]} Quer saber sobre algum outro assunto?`,
      };
    }

    if (mode === "wikipedia") {
      let topic = String(args?.topic || "").trim();
      if (!topic) {
        topic = String(ctx.rawTranscript || "")
          .replace(/^(?:oi\s+|ol[aá]\s+)?(?:[ôo]nix|ônibus|unix)?[,.\s]*/i, "")
          .replace(/^.*?\b(?:wikipedia\s+sobre|pesquisa(?:r)?\s+(?:na\s+wikipedia\s+)?sobre|sobre)\s+/i, "")
          .replace(/[?.!]+$/g, "")
          .trim();
      }
      if (!topic) {
        return { status: "error", reply: "Diga qual tema você quer que eu pesquise na Wikipédia." };
      }
      const slug = encodeURIComponent(topic.replace(/\s+/g, "_"));
      const url = `https://pt.wikipedia.org/api/rest_v1/page/summary/${slug}`;
      ctx.egressLogger?.log({
        destination: url,
        category: "wikipedia_lookup",
        summary: `Consulta Wikipédia PT-BR (${topic})`,
        authorizedByVoice: true,
      });
      try {
        const res = await (ctx.fetchFn || fetch)(url, {
          headers: { "User-Agent": "OnixVoiceAssistant/1.0" },
          signal: AbortSignal.timeout(6000),
        });
        if (!res.ok) {
          return { status: "ok", reply: `Não encontrei um resumo direto para "${topic}" na Wikipédia em português.` };
        }
        const data = await res.json();
        const extract = String(data?.extract || "").trim();
        if (!extract) {
          return { status: "ok", reply: `A página de "${topic}" na Wikipédia está sem resumo disponível.` };
        }
        const concise = extract.split(/(?<=[.!?])\s+/).slice(0, 2).join(" ");
        return { status: "ok", reply: concise };
      } catch {
        return { status: "offline", reply: "Sem internet para consultar a Wikipédia agora." };
      }
    }

    return {
      status: "ok",
      reply: `Estou por aqui, ${ctx.config?.profile?.owner_name || "Loreny"}. Como foi seu dia até agora?`,
    };
  },
};
