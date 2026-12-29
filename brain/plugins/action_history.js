import { normalizeText } from "../src/security.js";

export default {
  name: "action_history",
  description:
    "Desfaz a última ação reversível, consulta o registro de ações e ajusta níveis de autonomia (livre, avisa, confirma, nunca).",
  phrases: [
    "desfaz isso",
    "desfazer",
    "desfazer ultima acao",
    "desfaz a ultima acao",
    "voltar atras",
    "registro de acoes",
    "o que voce fez",
    "ultimas acoes",
    "historico de acoes",
    "nivel de autonomia",
    "niveis de autonomia",
    "autonomia de",
  ],
  risk: "low",
  parametersSchema: {
    type: "object",
    additionalProperties: false,
    properties: {
      mode: { type: "string", enum: ["undo", "journal", "autonomy_get", "autonomy_set"] },
      actionName: { type: "string", maxLength: 64 },
      level: { type: "string", enum: ["livre", "avisa", "confirma", "nunca"] },
      limit: { type: "number" },
    },
  },

  async execute(args, ctx) {
    const norm = normalizeText(ctx.transcript || ctx.rawTranscript || "");
    let mode = args?.mode;
    if (!mode) {
      if (/\b(desfaz|desfazer|voltar\s+atras)\b/.test(norm)) {
        mode = "undo";
      } else if (/\bautonomia\b/.test(norm)) {
        const setMatch = norm.match(/\b(livre|avisa|confirma|nunca)\b/);
        mode = setMatch ? "autonomy_set" : "autonomy_get";
      } else {
        mode = "journal";
      }
    }

    if (mode === "undo") {
      if (typeof ctx.undoLastAction !== "function") {
        return { status: "error", reply: "Função de desfazer indisponível." };
      }
      const res = ctx.undoLastAction();
      return { status: res.ok ? "ok" : "error", undone: res.ok, reply: res.reply };
    }

    if (mode === "autonomy_set") {
      const targetAction =
        String(args?.actionName || "").trim() ||
        (norm.match(/\b(?:autonomia\s+de|colocar|coloca|definir|define)\s+([a-z0-9_]+)\b/)?.[1] || "");
      const targetLevel =
        String(args?.level || "").trim() ||
        (norm.match(/\b(livre|avisa|confirma|nunca)\b/)?.[1] || "");
      if (!targetAction || !targetLevel) {
        return {
          status: "error",
          reply: "Informe a ação e o nível (livre, avisa, confirma ou nunca). Ex.: autonomia de open_app em confirma.",
        };
      }
      const res = ctx.setAutonomyLevel?.(targetAction, targetLevel);
      if (!res?.ok) {
        return { status: "denied", reply: res?.reason || "Não foi possível alterar o nível de autonomia." };
      }
      return {
        status: "ok",
        autonomy: res,
        reply: `Autonomia de "${res.actionName}" definida como "${res.level}".`,
      };
    }

    if (mode === "autonomy_get") {
      const snap = ctx.getAutonomySnapshot?.() || { defaultSafe: "livre", overrides: {} };
      const custom = Object.entries(snap.overrides || {})
        .map(([k, v]) => `${k}: ${v}`)
        .join(", ");
      return {
        status: "ok",
        autonomy: snap,
        reply: custom
          ? `Autonomia padrão segura: ${snap.defaultSafe}. Regras configuradas: ${custom}.`
          : `Autonomia padrão segura: ${snap.defaultSafe}. Níveis ativos: livre, avisa, confirma e nunca.`,
      };
    }

    const limit = Math.max(1, Math.min(20, Number(args?.limit || 6)));
    const rows = ctx.db?.listActionJournal?.(limit) || [];
    if (!rows.length) {
      return { status: "ok", entries: [], reply: "Ainda não há ações registradas no diário." };
    }
    const items = rows.map(
      (r) =>
        `${r.action_name} (${r.autonomy_level}, ${r.undone ? "desfeita" : r.status})`
    );
    return {
      status: "ok",
      entries: rows,
      reply: `Últimas ${rows.length} ações: ${items.join("; ")}.`,
    };
  },
};
