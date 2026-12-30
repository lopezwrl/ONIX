/**
 * Autonomous web research plugin (Camada A):
 * Opens a search tab in the user's browser (Brave/default, shell:false) AND fetches
 * a sanitized summary over HTTPS to report back in chat/voice as soon as it finishes.
 */

import { openUrlInBrowser } from "../src/os_helpers.js";

function normalize(t) {
  return String(t || "")
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "");
}

function extractResearchQuery(rawTranscript, explicitQuery = "") {
  if (explicitQuery && String(explicitQuery).trim()) {
    return String(explicitQuery).trim();
  }
  const text = String(rawTranscript || "").trim();
  const patterns = [
    /(?:pesquis[ae]r?|procur[ae]r?|busc[ae]r?)\s+(?:no\s+brave\s+|no\s+navegador\s+|na\s+web\s+|no\s+google\s+)?(?:sobre\s+|por\s+)?(.+?)(?:\s+e\s+(?:me\s+)?(?:mostr|resum|fale|diga|traga|expliq).*)?$/i,
    /(?:sobre\s+)(.+?)(?:\s+e\s+(?:me\s+)?(?:mostr|resum|fale|diga|traga|expliq).*)?$/i,
  ];
  for (const re of patterns) {
    const m = text.match(re);
    if (m && m[1]) {
      const cleaned = m[1]
        .replace(/\b(no\s+brave|no\s+navegador|em\s+uma\s+aba|numa\s+aba|assim\s+que\s+acabar|assim\s+que\s+terminar)\b/gi, "")
        .replace(/\s+/g, " ")
        .trim();
      if (cleaned.length >= 2) return cleaned;
    }
  }
  return "";
}

function sanitizeWebText(text, maxChars = 650) {
  const clean = String(text || "")
    .replace(/<[^>]+>/g, " ")
    .replace(/[\u0000-\u001F\u007F]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return clean.length > maxChars ? `${clean.slice(0, maxChars - 3)}...` : clean;
}

function openBrowserUrlSafe(url, systemProfile) {
  try {
    const browserPath = systemProfile?.defaultBrowserPath || systemProfile?.installedBrowsers?.brave || null;
    if (process.platform === "win32") {
      if (browserPath) {
        const child = spawn(browserPath, [url], { detached: true, stdio: "ignore", shell: false, windowsHide: true });
        child.unref();
        return true;
      }
      const child = spawn("cmd.exe", ["/c", "start", "", url], { detached: true, stdio: "ignore", shell: false, windowsHide: true });
      child.unref();
      return true;
    }
    const opener = process.platform === "darwin" ? "open" : "xdg-open";
    const child = spawn(opener, [url], { detached: true, stdio: "ignore", shell: false });
    child.unref();
    return true;
  } catch {
    return false;
  }
}

async function fetchSummary(query, { fetchFn = fetch, egressLogger } = {}) {
  const enc = encodeURIComponent(query);

  // 1. Wikipedia PT-BR REST summary (fast, clean, Portuguese)
  const wikiUrl = `https://pt.wikipedia.org/api/rest_v1/page/summary/${enc}`;
  egressLogger?.log?.({
    destination: "https://pt.wikipedia.org/api/rest_v1/page/summary/*",
    category: "web_research",
    byteCount: query.length,
    summary: `Pesquisa rápida na web sobre "${query.slice(0, 60)}"`,
    authorizedByVoice: true,
  });
  try {
    const res = await fetchFn(wikiUrl, {
      headers: { "User-Agent": "ONIX-Assistant/1.0", Accept: "application/json" },
      signal: AbortSignal.timeout(7000),
    });
    if (res.ok) {
      const data = await res.json();
      if (data?.extract && data.type !== "disambiguation") {
        return {
          title: sanitizeWebText(data.title || query, 80),
          summary: sanitizeWebText(data.extract, 600),
          sourceUrl: String(data?.content_urls?.desktop?.page || ""),
        };
      }
    }
  } catch {
    // Fallback below
  }

  // 2. DuckDuckGo Instant Answer API fallback
  const ddgUrl = `https://api.duckduckgo.com/?q=${enc}&format=json&no_html=1&skip_disambig=1`;
  try {
    const res = await fetchFn(ddgUrl, {
      headers: { "User-Agent": "ONIX-Assistant/1.0", Accept: "application/json" },
      signal: AbortSignal.timeout(7000),
    });
    if (res.ok) {
      const data = await res.json();
      const abstract = String(data?.AbstractText || "").trim();
      const related = Array.isArray(data?.RelatedTopics)
        ? data.RelatedTopics.map((t) => t?.Text).filter(Boolean).slice(0, 2).join(" ")
        : "";
      const text = abstract || related;
      if (text) {
        return {
          title: sanitizeWebText(data.Heading || query, 80),
          summary: sanitizeWebText(text, 600),
          sourceUrl: String(data.AbstractURL || ""),
        };
      }
    }
  } catch {
    // No online summary
  }

  return null;
}

export default {
  name: "web_research",
  description: "Abre uma aba no navegador (Brave/padrão), pesquisa um assunto e devolve o resumo assim que terminar.",
  risk: "low",
  parametersSchema: {
    type: "object",
    additionalProperties: false,
    properties: {
      query: { type: "string" },
      openBrowser: { type: "boolean" },
    },
  },
  phrases: [
    "abra uma aba no brave",
    "abre uma aba no brave",
    "pesquise no brave",
    "pesquisa no brave",
    "pesquise sobre",
    "pesquisa sobre",
    "me mostre o resultado",
    "me mostra o resultado",
    "pesquise na web e me mostre",
    "pesquisa na web e me resume",
  ],
  async execute(args, ctx) {
    const raw = String(ctx.rawTranscript || ctx.transcript || "");
    const query = extractResearchQuery(raw, args?.query);
    if (!query) {
      return {
        status: "ok",
        reply: "Qual assunto você quer que eu pesquise e resuma para você?",
      };
    }

    if (ctx.config?.privacy?.offline_only) {
      return {
        status: "offline",
        reply: `Modo offline ativo: não posso pesquisar "${query}" na internet agora.`,
      };
    }

    const norm = normalize(raw);
    const explicitOpen =
      args?.openBrowser === true ||
      /\b(abr[aei]r?|abre|abra)\s+(?:uma\s+|o\s+)?(?:aba|janela|navegador|brave|chrome|edge|firefox|opera)\b/i.test(norm);
    const searchUrl = `https://www.google.com/search?q=${encodeURIComponent(query)}`;
    const shouldOpen = explicitOpen && args?.openBrowser !== false && !ctx.dryRun;
    const browserName = ctx.systemProfile?.defaultBrowser || "navegador";
    const opened = shouldOpen ? openUrlInBrowser(searchUrl, ctx) : false;

    const result = await fetchSummary(query, {
      fetchFn: ctx.fetchFn || fetch,
      egressLogger: ctx.egressLogger,
    });

    if (result?.summary) {
      const prefix = opened
        ? `Abri uma aba no ${browserName} pesquisando "${query}". `
        : `Pesquisei sobre "${query}". `;
      return {
        status: "ok",
        query,
        searchUrl,
        sourceUrl: result.sourceUrl,
        reply: `${prefix}Resultado encontrado: ${result.summary}`,
      };
    }

    return {
      status: "ok",
      query,
      searchUrl,
      reply: opened
        ? `Abri uma aba no ${browserName} pesquisando sobre "${query}". Não encontrei um resumo curto automático, mas os resultados já estão abertos na tela.`
        : `Preparei a pesquisa sobre "${query}", mas não consegui obter um resumo automático no momento.`,
    };
  },
};
