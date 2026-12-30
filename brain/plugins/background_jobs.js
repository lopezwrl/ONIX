/**
 * Background Task Control plugin:
 * Lets the owner dispatch safe tasks in the background (headless/non-intrusive),
 * inspect active jobs ("o que você está fazendo?"), and cancel them anytime.
 */

function normalize(t) {
  return String(t || "")
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "");
}

function stripBgPrefix(raw) {
  return String(raw || "")
    .replace(
      /^(?:onix[,\s]+)?(?:em\s+segundo\s+plano|no\s+fundo|em\s+background|roda(?:r)?\s+em\s+segundo\s+plano|faz(?:er)?\s+em\s+segundo\s+plano|executa(?:r)?\s+em\s+segundo\s+plano)\s*[:,]?\s*/i,
      ""
    )
    .trim();
}

export default {
  name: "background_jobs",
  description: "Executa tarefas seguras em segundo plano sem roubar foco, lista progresso e cancela tarefas.",
  risk: "low",
  phrases: [
    "em segundo plano",
    "roda em segundo plano",
    "faz em segundo plano",
    "executa em segundo plano",
    "o que voce esta fazendo",
    "tarefas em segundo plano",
    "status das tarefas",
    "cancelar tarefas",
    "parar tarefas em segundo plano",
  ],
  async execute(args, ctx) {
    const manager = ctx.backgroundTasks;
    if (!manager) {
      return { status: "error", reply: "Gerenciador de tarefas em segundo plano indisponível." };
    }

    const raw = String(ctx.rawTranscript || ctx.transcript || "");
    const norm = normalize(raw);

    if (norm.includes("cancelar tarefa") || norm.includes("parar tarefa") || args?.mode === "cancel") {
      const cancelled = manager.cancelAll();
      return {
        status: "ok",
        cancelled,
        reply: cancelled
          ? `Cancelei ${cancelled} tarefa(s) em segundo plano.`
          : "Não havia nenhuma tarefa rodando em segundo plano.",
      };
    }

    if (
      norm.includes("o que voce esta fazendo") ||
      norm.includes("status das tarefas") ||
      (norm.includes("tarefas em segundo plano") && !norm.includes("roda") && !norm.includes("faz") && !norm.includes("executa")) ||
      args?.mode === "list"
    ) {
      const jobs = manager.list(6);
      if (!jobs.length) {
        return { status: "ok", jobs: [], reply: "Não há tarefas rodando nem recentes em segundo plano." };
      }
      const running = jobs.filter((j) => j.status === "running" || j.status === "queued");
      const summary = jobs
        .slice(0, 4)
        .map((j) => `#${j.id} (${j.status}): ${j.label}`)
        .join(" | ");
      return {
        status: "ok",
        jobs,
        reply: running.length
          ? `Estou trabalhando em ${running.length} tarefa(s) em segundo plano: ${summary}.`
          : `Nenhuma tarefa rodando agora. Últimas tarefas: ${summary}.`,
      };
    }

    const innerCommand = String(args?.command || stripBgPrefix(raw)).trim();
    if (!innerCommand) {
      return {
        status: "ok",
        reply: "Diga o que quer que eu faça em segundo plano, por exemplo: 'em segundo plano pesquise sobre IA' ou 'em segundo plano analise o projeto ONIX'.",
      };
    }

    const innerNorm = normalize(innerCommand);
    const plugins = ctx.pluginRegistry?.plugins || ctx.pluginRegistry;
    let targetPlugin = null;
    let targetArgs = {};

    if (/\b(audit|performance\s+do\s+site|testar\s+site|analisar\s+site|seguranca\s+do\s+site|https?:\/\/)/.test(innerNorm) && plugins?.get?.("site_audit")) {
      targetPlugin = plugins.get("site_audit");
      targetArgs = {};
    } else if (/\b(hotel|hoteis|hospedag|pousad)/.test(innerNorm) && plugins?.get?.("hotel_research")) {
      targetPlugin = plugins.get("hotel_research");
      targetArgs = { openBrowser: false };
    } else if (/\b(pesquis|procur|busc|resum)/.test(innerNorm) && plugins?.get?.("web_research")) {
      targetPlugin = plugins.get("web_research");
      targetArgs = { openBrowser: false }; // 100% background: never steals user's Brave window!
    } else if (/\b(pasta|foto|fotos|imagen|baix)/.test(innerNorm) && plugins?.get?.("media_collector")) {
      targetPlugin = plugins.get("media_collector");
      targetArgs = {};
    } else if (/\b(projet|codigo|repo|git|analis|revis)/.test(innerNorm) && plugins?.get?.("project_analyst")) {
      targetPlugin = plugins.get("project_analyst");
      targetArgs = {};
    }

    if (!targetPlugin) {
      return {
        status: "ok",
        reply: "No modo segundo plano, posso pesquisar na web, criar pasta com fotos ou analisar projetos/código sem atrapalhar sua tela.",
      };
    }

    const job = manager.enqueue({
      label: innerCommand.slice(0, 80),
      pluginName: targetPlugin.name,
      run: async (signal) => {
        if (signal.aborted) return { reply: "Cancelada." };
        return targetPlugin.execute(targetArgs, {
          ...ctx,
          rawTranscript: innerCommand,
          transcript: innerCommand,
        });
      },
    });

    return {
      status: "ok",
      job,
      reply: `Combinado! Iniciei a tarefa #${job.id} em segundo plano ("${job.label}") sem mexer na sua tela. Te aviso assim que terminar.`,
    };
  },
};
