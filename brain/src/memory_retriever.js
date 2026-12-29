import { normalizeText } from "./security.js";

export const MEMORY_CATEGORIES = Object.freeze(["preference", "routine", "project", "person"]);

export const CATEGORY_LABELS_PT = Object.freeze({
  preference: "Preferências",
  routine: "Rotina",
  project: "Projetos",
  person: "Pessoas",
});

const CATEGORY_ALIASES = new Map([
  ["preference", "preference"],
  ["preferencia", "preference"],
  ["preferencias", "preference"],
  ["gosto", "preference"],
  ["gostos", "preference"],
  ["routine", "routine"],
  ["rotina", "routine"],
  ["rotinas", "routine"],
  ["habito", "routine"],
  ["habitos", "routine"],
  ["project", "project"],
  ["projeto", "project"],
  ["projetos", "project"],
  ["trabalho", "project"],
  ["person", "person"],
  ["pessoa", "person"],
  ["pessoas", "person"],
  ["contato", "person"],
  ["contatos", "person"],
  ["familia", "person"],
]);

const PT_STOPWORDS = new Set([
  "a", "o", "as", "os", "um", "uma", "uns", "umas", "de", "do", "da", "dos", "das",
  "em", "no", "na", "nos", "nas", "por", "para", "pra", "com", "sem", "sob", "sobre",
  "e", "ou", "mas", "que", "se", "ao", "aos", "eu", "me", "meu", "minha", "meus", "minhas",
  "voce", "vc", "seu", "sua", "seus", "suas", "ele", "ela", "eles", "elas", "isso", "isto",
  "aquilo", "aqui", "ali", "la", "ja", "so", "mais", "muito", "muita", "bem", "mal",
  "ter", "ser", "estar", "foi", "era", "sou", "estou", "tem", "tenho", "vai", "vou",
  "onix", "computador", "assistente", "oi", "ola", "favor", "porfavor", "pode", "quero",
  "fazer", "faz", "dizer", "diz", "saber", "sabe", "lembra", "lembre", "esquece", "esqueca",
  "mim", "hoje", "agora", "qual", "quais", "como", "onde", "quando", "porque", "quanto",
]);

const SECRET_PATTERNS = [
  /\bAIza[0-9A-Za-z\-_]{20,}\b/,
  /\bsk-[A-Za-z0-9\-_]{16,}\b/,
  /\b(?:ghp|gho|ghu|ghs)_[A-Za-z0-9]{20,}\b/,
  /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/,
  /\bBearer\s+[A-Za-z0-9\-._~+/]+=*/i,
  /\b(?:minha\s+senha|senha\s+(?:e|eh|do|da|de)|meu\s+pin|pin\s+(?:e|eh)|codigo\s+cvv|cvv|chave\s+privada|api[_\s-]?key|token\s+secreto)\s*[:=]?\s*\S+/i,
  /\b\d{4}[\s-]?\d{4}[\s-]?\d{4}[\s-]?\d{4}\b/,
];

const PERSON_HINTS =
  /\b(mae|pai|irma|irmao|avo|tia|tio|prima|primo|amiga|amigo|namorado|namorada|esposo|esposa|chefe|professor|professora|medico|medica|dentista|colega|cliente|nicoly|nicole|aniversario|telefone|contato|familia|filho|filha)\b/;
const PROJECT_HINTS =
  /\b(projeto|projetos|repositorio|repo|github|codigo|sistema|aplicativo|app|onix|tcc|faculdade|curso|sprint|entrega|deploy|python|node|nodejs|react|api|banco|sqlcipher|portfolio|trabalho|startup|site)\b/;
const ROUTINE_HINTS =
  /\b(todo\s+dia|todos\s+os\s+dias|toda\s+manha|toda\s+tarde|toda\s+noite|toda\s+segunda|toda\s+terca|toda\s+quarta|toda\s+quinta|toda\s+sexta|todo\s+sabado|todo\s+domingo|rotina|acordo|acordar|durmo|dormir|almoco|jantar|academia|treino|reuniao\s+semanal|sempre\s+as|horario|de\s+manha|a\s+noite|\bas\s+\d{1,2}(?:h|:\d{2}|\s+horas))\b/;
const PREFERENCE_HINTS =
  /\b(prefiro|preferencia|gosto|adoro|amo|odeio|nao\s+gosto|detesto|favorito|favorita|curto|alergia|alergico|alergica|vegetariano|vegana|sem\s+acucar|cafe|cha|musica|cor|tema\s+escuro|modo\s+escuro|me\s+chame|sempre\s+responda)\b/;

export function normalizeCategory(raw) {
  const norm = normalizeText(raw);
  if (!norm) return "";
  return CATEGORY_ALIASES.get(norm) || "";
}

export function containsSensitiveSecret(text) {
  const s = String(text || "");
  if (!s.trim()) return false;
  return SECRET_PATTERNS.some((re) => re.test(s));
}

export function tokenizePt(text) {
  const norm = normalizeText(text);
  if (!norm) return [];
  return norm
    .split(/\s+/)
    .map((t) => t.trim())
    .filter((t) => t.length >= 2 && !PT_STOPWORDS.has(t));
}

export function inferMemoryCategory(text) {
  const norm = normalizeText(text);
  if (!norm) return "preference";
  if (ROUTINE_HINTS.test(norm)) return "routine";
  if (PROJECT_HINTS.test(norm)) return "project";
  if (PERSON_HINTS.test(norm)) return "person";
  if (PREFERENCE_HINTS.test(norm)) return "preference";
  return "preference";
}

export function extractMemoryTags(text, category = "") {
  const tokens = tokenizePt(text);
  const unique = [];
  for (const tok of tokens) {
    if (tok.length >= 3 && !unique.includes(tok)) {
      unique.push(tok);
    }
    if (unique.length >= 6) break;
  }
  if (category && !unique.includes(category)) {
    unique.unshift(category);
  }
  return unique.slice(0, 6);
}

function tokensMatch(qTok, dTok) {
  if (qTok === dTok) return 1.0;
  if (qTok.length >= 4 && dTok.length >= 4) {
    const minLen = Math.min(qTok.length, dTok.length);
    const prefixLen = Math.min(5, minLen);
    if (qTok.slice(0, prefixLen) === dTok.slice(0, prefixLen)) {
      return 0.72;
    }
  }
  return 0;
}

function detectQueryCategories(queryNorm) {
  const cats = new Set();
  if (ROUTINE_HINTS.test(queryNorm) || /\b(rotina|horario|manha|noite|semana|diario|habito)\b/.test(queryNorm)) {
    cats.add("routine");
  }
  if (PROJECT_HINTS.test(queryNorm)) {
    cats.add("project");
  }
  if (PERSON_HINTS.test(queryNorm) || /\b(quem\s+e|contato|aniversario|email\s+d[oa]|mensagem\s+pra|mensagem\s+para)\b/.test(queryNorm)) {
    cats.add("person");
  }
  if (PREFERENCE_HINTS.test(queryNorm) || /\b(recomenda|sugere|indica|escolhe|estilo|gosto)\b/.test(queryNorm)) {
    cats.add("preference");
  }
  return cats;
}

/**
 * Selects only the personal memories relevant to the current query,
 * stripping anything that looks like a secret and enforcing strict size caps.
 */
export function selectRelevantMemories(
  memories,
  queryText,
  { maxItems = 4, maxTotalChars = 420, minScore = 0.18 } = {}
) {
  if (!Array.isArray(memories) || memories.length === 0) return [];
  const queryNorm = normalizeText(queryText);
  const queryTokens = [...new Set(tokenizePt(queryText))];
  if (!queryNorm || queryTokens.length === 0) return [];

  const safeMemories = memories.filter((m) => {
    const content = String(m?.content || "").trim();
    return content && !containsSensitiveSecret(content);
  });
  if (!safeMemories.length) return [];

  // Document frequency for lightweight IDF weighting
  const df = new Map();
  const docTokensList = safeMemories.map((m) => {
    const combined = `${m.memory_key || ""} ${m.content || ""} ${m.tags || ""}`;
    const toks = [...new Set(tokenizePt(combined))];
    for (const t of toks) {
      df.set(t, (df.get(t) || 0) + 1);
    }
    return toks;
  });

  const queryCats = detectQueryCategories(queryNorm);
  const totalDocs = safeMemories.length;
  const scored = [];

  for (let i = 0; i < safeMemories.length; i += 1) {
    const mem = safeMemories[i];
    const docTokens = docTokensList[i];
    if (!docTokens.length) continue;

    let lexicalSum = 0;
    let maxPossible = 0;
    let matchedCount = 0;

    for (const qt of queryTokens) {
      const idf = Math.log(1 + (totalDocs + 1) / ((df.get(qt) || 0) + 1));
      maxPossible += idf;
      let bestMatch = 0;
      for (const dt of docTokens) {
        const s = tokensMatch(qt, dt);
        if (s > bestMatch) bestMatch = s;
        if (bestMatch === 1.0) break;
      }
      if (bestMatch > 0) {
        lexicalSum += bestMatch * idf;
        matchedCount += 1;
      }
    }

    const normLexical = maxPossible > 0 ? lexicalSum / maxPossible : 0;
    const keyNorm = normalizeText(mem.memory_key || "");
    const keyHit = keyNorm && keyNorm.length >= 3 && queryNorm.includes(keyNorm) ? 0.35 : 0;
    const catBoost = queryCats.has(mem.category) && (matchedCount > 0 || keyHit > 0) ? 0.14 : 0;

    // Only allow pure category match if user explicitly asked about that category (e.g. "meus projetos", "minha rotina")
    const explicitCategoryQuery =
      (mem.category === "project" && /\b(meus?\s+projetos?|projeto\s+atual)\b/.test(queryNorm)) ||
      (mem.category === "routine" && /\b(minha\s+rotina|meus?\s+habitos?)\b/.test(queryNorm)) ||
      (mem.category === "preference" && /\b(minhas?\s+preferencias?|meus?\s+gostos?)\b/.test(queryNorm)) ||
      (mem.category === "person" && /\b(minhas?\s+pessoas?|meus?\s+contatos?)\b/.test(queryNorm));

    const score = normLexical + keyHit + catBoost + (explicitCategoryQuery ? 0.3 : 0);

    if (score >= minScore) {
      scored.push({ mem, score, updatedAt: String(mem.updated_at || mem.created_at || "") });
    }
  }

  scored.sort((a, b) => b.score - a.score || b.updatedAt.localeCompare(a.updatedAt));

  const picked = [];
  let charBudget = 0;
  for (const item of scored) {
    if (picked.length >= maxItems) break;
    const contentLen = String(item.mem.content || "").length + 18;
    if (picked.length > 0 && charBudget + contentLen > maxTotalChars) break;
    picked.push({
      id: item.mem.id,
      category: item.mem.category,
      memory_key: item.mem.memory_key || "",
      content: String(item.mem.content || "").slice(0, 180),
      score: Number(item.score.toFixed(3)),
    });
    charBudget += contentLen;
  }

  return picked;
}

export function findMatchingMemoriesForForget(memories, queryText) {
  if (!Array.isArray(memories) || !memories.length) return [];
  const normQuery = normalizeText(queryText);
  if (!normQuery) return [];

  // 1. Direct normalized substring match (handles Portuguese accents cleanly)
  const direct = memories.filter((m) => {
    const hay = normalizeText(`${m.memory_key || ""} ${m.content || ""} ${m.tags || ""}`);
    return hay.includes(normQuery);
  });
  if (direct.length > 0) return direct;

  // 2. Fallback to relevance scorer with higher precision threshold
  const scored = selectRelevantMemories(memories, queryText, {
    maxItems: 5,
    maxTotalChars: 2000,
    minScore: 0.32,
  });
  const idSet = new Set(scored.map((s) => s.id));
  return memories.filter((m) => idSet.has(m.id));
}

export function formatMemoriesForPrompt(selectedMemories) {
  if (!Array.isArray(selectedMemories) || selectedMemories.length === 0) {
    return { text: "", count: 0, categories: [], ids: [] };
  }
  const labels = {
    preference: "preferência",
    routine: "rotina",
    project: "projeto",
    person: "pessoa",
  };
  const lines = selectedMemories.map((m) => {
    const tag = labels[m.category] || m.category;
    const keyPart = m.memory_key ? `${m.memory_key}: ` : "";
    return `[${tag}] ${keyPart}${m.content}`;
  });
  return {
    text: lines.join("; "),
    count: selectedMemories.length,
    categories: [...new Set(selectedMemories.map((m) => m.category))],
    ids: selectedMemories.map((m) => m.id),
  };
}
