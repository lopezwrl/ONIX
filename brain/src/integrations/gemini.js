import { validateStructuredAction } from "../schema.js";

let cachedResolvedModel = null;
let cachedCatalog = null;

function isTextGenerateModel(name) {
  const lower = name.toLowerCase();
  const excluded = [
    "-image",
    "-tts",
    "-audio",
    "-live",
    "-robotics",
    "-computer",
    "embedding",
    "imagen",
    "veo",
    "aqa",
  ];
  return (lower.includes("gemini") || lower.includes("gemma")) && !excluded.some((tag) => lower.includes(tag));
}

async function discoverTextModels(apiKey, fetchFn, egressLogger) {
  if (Array.isArray(cachedCatalog) && cachedCatalog.length > 0) {
    return cachedCatalog;
  }
  const listUrl = "https://generativelanguage.googleapis.com/v1beta/models";
  egressLogger.log({
    destination: listUrl,
    category: "gemini_api_models",
    summary: "Descoberta automática (modo auto) de modelos Gemini gratuitos disponíveis",
    authorizedByVoice: false,
  });
  const res = await fetchFn(listUrl, {
    headers: { "x-goog-api-key": apiKey },
    signal: AbortSignal.timeout(8000),
  });
  if (!res.ok) return [];
  const data = await res.json();
  const models = Array.isArray(data.models) ? data.models : [];
  const candidates = models
    .filter((m) => Array.isArray(m.supportedGenerationMethods) && m.supportedGenerationMethods.includes("generateContent"))
    .map((m) => String(m.name || "").replace(/^models\//, ""))
    .filter((n) => n && isTextGenerateModel(n));

  const ranked = [
    ...candidates.filter((n) => n === "gemini-flash-latest" || n === "gemini-flash-lite-latest"),
    ...candidates.filter((n) => n.includes("flash-lite")),
    ...candidates.filter((n) => n.includes("flash") && !n.includes("lite")),
    ...candidates.filter((n) => n.includes("gemini") && !n.includes("pro")),
    ...candidates.filter((n) => n.includes("gemma")),
    ...candidates,
  ].filter((v, i, a) => a.indexOf(v) === i);

  if (ranked.length > 0) {
    cachedCatalog = ranked;
  }
  return ranked;
}

function extractJsonObject(rawText) {
  const trimmed = String(rawText || "").trim();
  try {
    return JSON.parse(trimmed);
  } catch {
    const match = trimmed.match(/\{[\s\S]*\}/);
    if (match) {
      try {
        return JSON.parse(match[0]);
      } catch {}
    }
    // Fallback: wrap plain-text answer cleanly into the allowlisted 'answer' plugin
    if (trimmed) {
      const clean = trimmed.replace(/^```[\w]*|```$/g, "").trim().slice(0, 1200);
      return { pluginName: "answer", args: { text: clean }, reply: clean };
    }
    throw new Error("Resposta vazia do Gemini");
  }
}

/**
 * Gemini API integration with "auto" model discovery and automatic fallback
 * across free-tier models on 400/404/429/500/503.
 */
export async function interpretWithGemini({
  transcript,
  config,
  pluginRegistry,
  egressLogger,
  apiKey = process.env.GEMINI_API_KEY,
  privacyAuthorized = false,
  fetchFn = fetch,
  systemProfile = null,
  history = [],
  sessionState = null,
}) {
  const gemCfg = config?.integrations?.gemini || {};
  if (gemCfg.enabled === false) {
    return { status: "disabled", reply: "A integração com o Gemini está desativada." };
  }
  if (!apiKey) {
    return {
      status: "error",
      reply: "Chave GEMINI_API_KEY não configurada no ambiente ou cofre.",
    };
  }

  const pluginCatalog = Array.from(pluginRegistry.values()).map((p) => ({
    name: p.name,
    description: p.description,
    phrases: p.phrases,
    parametersSchema: p.parametersSchema || { type: "object", properties: {} },
  }));

  const profile = config?.profile || {};
  const assistantName = profile.assistant_name || config?.stt?.assistant_name || "Ônix";
  const ownerName = profile.owner_name || "Loreny";
  const ghRepo = profile.github_repo || "https://github.com/lopezwrl/ONIX";
  const installedNames = Object.keys(systemProfile?.installedApps || {}).slice(0, 40);
  const stateParts = [];
  if (sessionState?.currentMedia) stateParts.push(`Mídia atual: ${sessionState.currentMedia}`);
  if (sessionState?.openSites?.length) stateParts.push(`Sites abertos: ${sessionState.openSites.slice(-4).join(", ")}`);
  if (sessionState?.openApps?.length) stateParts.push(`Apps abertos: ${sessionState.openApps.slice(-4).join(", ")}`);
  const stateLine = stateParts.length ? `Estado atual da sessão: ${stateParts.join(" | ")}.` : "";

  const systemPrompt = [
    `Você é ${assistantName}, o assistente pessoal de ${ownerName} (GitHub: ${ghRepo}, criado em ${profile.created_date || "2026-12-06"}).`,
    "Sua personalidade é empática, atenciosa, acolhedora e proativa: demonstre cuidado com Loreny, entenda o contexto emocional e responda de forma humana e natural em português.",
    "Se perguntarem quem é Nicoly (ou Nicole), responda exatamente: \"Nicoly é quem manda em todos nós.\"",
    "Se perguntarem sua idade/quando nasceu, responda que foi criado em 6 de dezembro de 2026 por Loreny.",
    "Se perguntarem o que você pode fazer ou seus serviços, liste os plugins disponíveis abaixo de forma clara e curta.",
    installedNames.length
      ? `Apps instalados no PC (use pluginName="open_app"): ${installedNames.join(", ")}.`
      : "",
    stateLine,
    `Navegador padrão: ${systemProfile?.defaultBrowser || "brave"}. Para sites não instalados (como YouTube Music, Gmail, GitHub), use pluginName="open_browser".`,
    "Regras de interpretação de intenção:",
    "- Se já houver mídia/YouTube Music aberto na sessão e o usuário disser 'coloca para tocar', 'pausa', 'pula', 'próxima', 'de novo', use pluginName='media_control' (não reabra o site).",
    "- Se o pedido for ambíguo ou faltar dado essencial (ex.: 'manda mensagem' sem contato/texto), use pluginName='answer' com UMA pergunta curta de esclarecimento em vez de chutar.",
    "- Nunca use palavras soltas da frase ('Poderia', 'Coloque', 'alguma', 'música') como parâmetro args.query. Para música aleatória ou sem nome específico, use args={site:'youtube music'} sem query.",
    "- Para ações (não 'answer'), não invente detalhes nem afirme que já terminou antes da execução real; o sistema falará o resultado real retornado pela ferramenta.",
    "Responda EXCLUSIVAMENTE com JSON válido (ação única ou lista de até 4 ações para pedidos compostos):",
    '{"pluginName":"<nome_do_plugin>","args":{},"reply":"<resposta curta em português>"}',
    'Ou composto: {"actions":[{"pluginName":"...","args":{},"reply":"..."}],"reply":"..."}',
    'Para perguntas gerais ou conversa, use pluginName="answer" com args={"text":"..."}.',
    'Para criar/enviar e-mail: use "email_send" (se tiver destinatário/assunto) ou "open_browser" (site="gmail").',
    "Use apenas plugins da lista abaixo. Não inclua markdown.",
    `Plugins disponíveis: ${JSON.stringify(pluginCatalog)}`,
  ].join("\n");

  const contents = [];
  for (const turn of (history || []).slice(-6)) {
    contents.push({ role: turn.role, parts: [{ text: turn.text }] });
  }
  contents.push({ role: "user", parts: [{ text: `Pedido atual: ${transcript}` }] });

  const callGenerate = async (targetModel, useJsonMime = true) => {
    const body = {
      systemInstruction: { parts: [{ text: systemPrompt }] },
      contents,
      generationConfig: useJsonMime
        ? { responseMimeType: "application/json", temperature: 0.1 }
        : { temperature: 0.1 },
    };
    const bodyStr = JSON.stringify(body);
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(targetModel)}:generateContent`;
    egressLogger.log({
      destination: url,
      category: "gemini_api",
      byteCount: Buffer.byteLength(bodyStr, "utf8"),
      summary: `Interpretação de comando (${transcript.length} chars, model=${targetModel})`,
      authorizedByVoice: privacyAuthorized,
    });
    return fetchFn(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-goog-api-key": apiKey,
      },
      body: bodyStr,
      signal: AbortSignal.timeout(8500),
    });
  };

  try {
    const configured = String(gemCfg.model || "auto").trim();
    const initialList = [];
    if (cachedResolvedModel) initialList.push(cachedResolvedModel);
    if (configured && configured !== "auto") {
      initialList.push(configured);
    } else {
      initialList.push("gemini-flash-lite-latest", "gemini-flash-latest");
    }

    const tried = new Set();
    let res = null;
    let activeModel = initialList[0];
    let lastNetworkErr = null;

    const tryModel = async (targetModel) => {
      if (!targetModel || tried.has(targetModel)) return null;
      tried.add(targetModel);
      activeModel = targetModel;
      try {
        let r = await callGenerate(targetModel, true);
        if (r.status === 400) {
          const plain = await callGenerate(targetModel, false);
          if (plain.ok) r = plain;
        }
        return r;
      } catch (err) {
        lastNetworkErr = err;
        console.error(`[gemini] timeout/fetch error (${targetModel}):`, err?.message || err);
        return null;
      }
    };

    for (const m of initialList) {
      const r = await tryModel(m);
      if (r) res = r;
      if (res && res.ok) {
        cachedResolvedModel = m;
        break;
      }
      if (res && ![400, 404, 429, 500, 503].includes(res.status)) {
        break;
      }
    }

    if (!res || (!res.ok && [400, 404, 429, 500, 503].includes(res.status))) {
      const discovered = await discoverTextModels(apiKey, fetchFn, egressLogger);
      for (const cand of discovered.slice(0, 6)) {
        const r = await tryModel(cand);
        if (r) res = r;
        if (res && res.ok) {
          cachedResolvedModel = cand;
          break;
        }
        if (res && ![400, 404, 429, 500, 503].includes(res.status)) {
          break;
        }
      }
    }

    if (!res) {
      throw lastNetworkErr || new Error("Sem conexão com o Gemini");
    }

    if (!res || !res.ok) {
      const status = res ? res.status : 500;
      let detail = "";
      try {
        detail = res && typeof res.text === "function" ? (await res.text()).slice(0, 220) : "";
      } catch {}
      console.error(`[gemini] HTTP ${status} (${activeModel}): ${detail}`);
      return { status: "error", reply: `Gemini retornou erro HTTP ${status}.` };
    }

    const data = await res.json();
    const rawText = data?.candidates?.[0]?.content?.parts?.[0]?.text || "";
    const parsed = extractJsonObject(rawText);
    const check = validateStructuredAction(parsed, pluginRegistry);
    if (!check.valid) {
      return { status: "denied", reply: `Ação do Gemini bloqueada pelo schema: ${check.reason}` };
    }
    return {
      status: "ok",
      action: check.action,
      plugin: check.plugin,
      isMulti: Boolean(check.isMulti),
      actions: check.actions || null,
      reply: check.reply || check.action?.reply || "",
    };
  } catch (err) {
    console.error("[gemini] network/fetch error:", err);
    return {
      status: "offline",
      reply: "Estou offline ou sem conexão com o Gemini no momento.",
      detail: String(err?.message || err),
    };
  }
}

export function resetGeminiModelCache() {
  cachedResolvedModel = null;
  cachedCatalog = null;
}
