import {
  CATEGORY_LABELS_PT,
  containsSensitiveSecret,
  extractMemoryTags,
  findMatchingMemoriesForForget,
  inferMemoryCategory,
  normalizeCategory,
} from "../src/memory_retriever.js";
import { normalizeText } from "../src/security.js";

function stripLeadingCommand(raw, patterns) {
  let out = String(raw || "").trim();
  out = out.replace(/^(?:(?:oi|ol[aá]|ei|hey)[,\s]+)?(?:[ôo]nix|computador|assistente)[,:\s]*/i, "").trim();
  for (const re of patterns) {
    const next = out.replace(re, "").trim();
    if (next !== out) {
      out = next;
      break;
    }
  }
  return out.replace(/^[,:.\-–—\s]+/, "").replace(/[.?!]+$/, "").trim();
}

function formatGroupedMemories(rows) {
  const order = ["preference", "routine", "project", "person"];
  const groups = new Map();
  for (const r of rows) {
    if (!groups.has(r.category)) groups.set(r.category, []);
    groups.get(r.category).push(r.content);
  }
  const parts = [];
  for (const cat of order) {
    const items = groups.get(cat);
    if (!items || !items.length) continue;
    const label = CATEGORY_LABELS_PT[cat] || cat;
    parts.push(`${label}: ${items.slice(0, 5).join("; ")}`);
  }
  return parts.join(". ");
}

export default {
  name: "personal_memory",
  description:
    "Salva, consulta e esquece memórias pessoais (preferências, rotina, projetos e pessoas) no banco criptografado SQLCipher.",
  phrases: [
    "lembra disso",
    "lembre disso",
    "lembra que",
    "lembre que",
    "guarda na memoria",
    "salva na memoria",
    "memoriza que",
    "o que voce sabe sobre mim",
    "o que voce lembra sobre mim",
    "quais sao minhas memorias",
    "minhas memorias",
    "listar memorias",
    "o que voce sabe sobre meus projetos",
    "o que voce sabe sobre minha rotina",
    "o que voce sabe sobre minhas preferencias",
    "esquece isso",
    "esqueca isso",
    "esquece que",
    "esqueca que",
    "apaga da memoria",
    "apagar memoria",
    "esquece tudo sobre mim",
    "esqueca tudo sobre mim",
  ],
  risk: "low",
  parametersSchema: {
    type: "object",
    additionalProperties: false,
    properties: {
      mode: { type: "string", enum: ["remember", "list", "forget"] },
      category: { type: "string", enum: ["preference", "routine", "project", "person", ""] },
      key: { type: "string", maxLength: 120 },
      content: { type: "string", maxLength: 400 },
      query: { type: "string", maxLength: 200 },
      all: { type: "boolean" },
      confirmAll: { type: "boolean" },
    },
  },

  async execute(args, ctx) {
    const norm = normalizeText(ctx.transcript || ctx.rawTranscript || "");
    const raw = String(ctx.rawTranscript || "").trim();

    let mode = args?.mode;
    if (!mode) {
      if (/\b(esquece|esqueca|apaga|apagar|remove|remover|deletar)\b/.test(norm)) {
        mode = "forget";
      } else if (
        /\b(o que voce sabe|o que voce lembra|quais sao minhas memorias|minhas memorias|listar memorias)\b/.test(norm)
      ) {
        mode = "list";
      } else {
        mode = "remember";
      }
    }

    if (mode === "remember") {
      const extracted =
        String(args?.content || "").trim() ||
        stripLeadingCommand(raw, [
          /^(?:por\s+favor\s+)?(?:lembra|lembre)\s+disso\s*(?:[:,-]|que)?\s*/i,
          /^(?:por\s+favor\s+)?(?:lembra|lembre|memoriza|memorize|guarda|guarde|salva|salve)\s+(?:na\s+mem[oó]ria\s+)?(?:que|disso)?\s*/i,
        ]);

      if (!extracted) {
        return {
          status: "ok",
          memoryAction: "await_remember_content",
          reply: "Pode dizer o que você quer que eu lembre.",
        };
      }

      if (containsSensitiveSecret(extracted)) {
        return {
          status: "denied",
          reply:
            "Não salvo senhas, chaves de API ou dados de cartão na memória comum. Use o cofre seguro do sistema para credenciais.",
        };
      }

      const explicitCat = normalizeCategory(args?.category || "");
      const category = explicitCat || inferMemoryCategory(extracted);
      const tags = extractMemoryTags(extracted, category);
      const saved = ctx.db.upsertPersonalMemory({
        category,
        key: String(args?.key || "").trim(),
        content: extracted,
        tags,
        source: "voice",
      });
      if (!saved) {
        return { status: "error", reply: "Não consegui salvar essa memória." };
      }

      if (ctx.sessionState) {
        ctx.sessionState.lastMemoryId = saved.id;
        ctx.sessionState.lastMemoryContent = saved.content;
      }

      const catLabel = (CATEGORY_LABELS_PT[saved.category] || saved.category).toLowerCase();
      return {
        status: "ok",
        memory: saved,
        reply: saved.updated
          ? `Atualizei na sua memória de ${catLabel}: ${saved.content}.`
          : `Guardado na sua memória de ${catLabel}: ${saved.content}.`,
      };
    }

    if (mode === "list") {
      let category = normalizeCategory(args?.category || "");
      if (!category) {
        if (/\bprojetos?\b/.test(norm)) category = "project";
        else if (/\brotinas?\b/.test(norm)) category = "routine";
        else if (/\bpreferencias?\b/.test(norm)) category = "preference";
        else if (/\bpessoas?\b/.test(norm)) category = "person";
      }

      let query = String(args?.query || "").trim();
      if (!query && !category) {
        const aboutMatch = raw.match(/(?:sabe|lembra)\s+sobre\s+(.+?)[?.!]*$/i);
        if (aboutMatch) {
          const candidate = aboutMatch[1].trim();
          const normCand = normalizeText(candidate);
          if (normCand && !["mim", "a minha pessoa", "eu"].includes(normCand)) {
            query = candidate;
          }
        }
      }

      const allRows = ctx.db.listPersonalMemories({ category, limit: 100 });
      const rows = query ? findMatchingMemoriesForForget(allRows, query) : allRows;

      if (!rows.length) {
        if (query) {
          return { status: "ok", memories: [], reply: `Ainda não tenho nada guardado sobre ${query}.` };
        }
        if (category) {
          const label = (CATEGORY_LABELS_PT[category] || category).toLowerCase();
          return { status: "ok", memories: [], reply: `Ainda não tenho nada guardado em ${label}.` };
        }
        return {
          status: "ok",
          memories: [],
          reply: "Ainda não guardei memórias sobre você. Quando quiser, diga: lembra disso.",
        };
      }

      if (ctx.sessionState && rows.length === 1) {
        ctx.sessionState.lastMemoryId = rows[0].id;
        ctx.sessionState.lastMemoryContent = rows[0].content;
      }

      const summary = formatGroupedMemories(rows);
      return {
        status: "ok",
        memories: rows,
        reply: `O que eu sei sobre você (${rows.length}): ${summary}.`,
      };
    }

    if (mode === "forget") {
      const wantsAll =
        Boolean(args?.all) ||
        /\b(esquece|esqueca|apaga|apagar)\s+tudo\s+(?:sobre\s+mim|da\s+memoria|das\s+minhas\s+memorias)\b/.test(norm);
      const category = normalizeCategory(args?.category || "");

      if (wantsAll) {
        if (!args?.confirmAll) {
          return {
            status: "ok",
            memoryAction: "await_forget_all_confirm",
            reply:
              "Isso vai apagar todas as suas memórias pessoais salvas. Diga sim para confirmar ou não para cancelar.",
          };
        }
        const wiped = ctx.db.forgetPersonalMemory({ all: true, category });
        if (ctx.sessionState) {
          ctx.sessionState.lastMemoryId = null;
          ctx.sessionState.lastMemoryContent = "";
        }
        return {
          status: "ok",
          deletedCount: wiped.deletedCount,
          reply:
            wiped.deletedCount > 0
              ? `Pronto, apaguei ${wiped.deletedCount} memória(s) do banco criptografado.`
              : "Não havia nenhuma memória salva para apagar.",
        };
      }

      const targetQuery =
        String(args?.query || args?.content || "").trim() ||
        stripLeadingCommand(raw, [
          /^(?:por\s+favor\s+)?(?:esquece|esque[çc]a|apaga|apagar|remove|remover)\s+(?:da\s+mem[oó]ria\s+)?(?:isso\s*)?(?:que|sobre|de)?\s*/i,
        ]);

      // "esquece isso" without extra text -> forget the last saved/referenced memory in this session
      if (!targetQuery) {
        const lastId = ctx.sessionState?.lastMemoryId;
        if (lastId) {
          const res = ctx.db.forgetPersonalMemory({ id: lastId });
          if (ctx.sessionState) {
            ctx.sessionState.lastMemoryId = null;
            ctx.sessionState.lastMemoryContent = "";
          }
          if (res.deletedCount > 0) {
            return {
              status: "ok",
              deletedCount: res.deletedCount,
              deleted: res.deleted,
              reply: `Pronto, esqueci: ${res.deleted[0].content}.`,
            };
          }
        }
        return {
          status: "ok",
          reply: "Diga o que você quer que eu esqueça, por exemplo: esquece que eu gosto de café.",
        };
      }

      const candidates = ctx.db.listPersonalMemories({ category, limit: 100 });
      const matches = findMatchingMemoriesForForget(candidates, targetQuery);
      if (!matches.length) {
        return {
          status: "ok",
          deletedCount: 0,
          reply: `Não encontrei nenhuma memória relacionada a "${targetQuery}".`,
        };
      }

      const res = ctx.db.forgetPersonalMemory({ ids: matches.map((m) => m.id) });
      if (ctx.sessionState && matches.some((m) => m.id === ctx.sessionState.lastMemoryId)) {
        ctx.sessionState.lastMemoryId = null;
        ctx.sessionState.lastMemoryContent = "";
      }
      const preview = res.deleted
        .slice(0, 3)
        .map((m) => m.content)
        .join("; ");
      return {
        status: "ok",
        deletedCount: res.deletedCount,
        deleted: res.deleted,
        reply:
          res.deletedCount === 1
            ? `Pronto, esqueci: ${preview}.`
            : `Pronto, esqueci ${res.deletedCount} memórias: ${preview}.`,
      };
    }

    return { status: "error", reply: "Ação de memória não reconhecida." };
  },
};
