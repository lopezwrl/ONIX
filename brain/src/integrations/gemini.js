import { validateStructuredAction } from "../schema.js";

let cachedResolvedModel = null;

async function discoverFlashModel(apiKey, fetchFn, egressLogger) {
  const listUrl = "https://generativelanguage.googleapis.com/v1beta/models";
  egressLogger.log({
    destination: listUrl,
    category: "gemini_api_models",
    summary: "Descoberta automática de modelo Gemini disponível",
    authorizedByVoice: false,
  });
  const res = await fetchFn(listUrl, {
    headers: { "x-goog-api-key": apiKey },
    signal: AbortSignal.timeout(8000),
  });
  if (!res.ok) return null;
  const data = await res.json();
  const models = Array.isArray(data.models) ? data.models : [];
  const candidates = models
    .filter((m) => Array.isArray(m.supportedGenerationMethods) && m.supportedGenerationMethods.includes("generateContent"))
    .map((m) => String(m.name || "").replace(/^models\//, ""))
    .filter(Boolean);

  const preferred = [
    ...candidates.filter((n) => n.includes("flash") && !n.includes("lite") && !n.includes("8b")),
    ...candidates.filter((n) => n.includes("flash")),
    ...candidates,
  ];
  return preferred[0] || null;
}

/**
 * Gemini API integration (online-only). Never sends emails or history
 * unless explicitly authorized by voice.
 */
export async function interpretWithGemini({
  transcript,
  config,
  pluginRegistry,
  egressLogger,
  apiKey = process.env.GEMINI_API_KEY,
  privacyAuthorized = false,
  fetchFn = fetch,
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

  const assistantName = config?.stt?.assistant_name || "Ônix";
  const systemPrompt = [
    `Você é ${assistantName}, o cérebro de um assistente de voz pessoal em português do Brasil.`,
    "Responda EXCLUSIVAMENTE com um JSON válido no formato:",
    '{"pluginName":"<nome_do_plugin>","args":{},"reply":"<resposta curta e natural em português>"}',
    "Para perguntas gerais ou conversa, use pluginName=\"answer\" com args={\"text\":\"...\"}.",
    "Use apenas um plugin existente da lista abaixo. Não inclua markdown.",
    `Plugins disponíveis: ${JSON.stringify(pluginCatalog)}`,
  ].join("\n");

  const body = {
    contents: [{ role: "user", parts: [{ text: `${systemPrompt}\n\nPedido: ${transcript}` }] }],
    generationConfig: { responseMimeType: "application/json", temperature: 0.1 },
  };
  const bodyStr = JSON.stringify(body);

  let model = cachedResolvedModel || gemCfg.model || "gemini-2.5-flash";

  const callGenerate = async (targetModel) => {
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
      signal: AbortSignal.timeout(10000),
    });
  };

  try {
    let res = await callGenerate(model);
    if (res.status === 404) {
      const discovered = await discoverFlashModel(apiKey, fetchFn, egressLogger);
      if (discovered && discovered !== model) {
        model = discovered;
        cachedResolvedModel = discovered;
        res = await callGenerate(model);
      }
    }
    if (!res.ok) {
      return { status: "error", reply: `Gemini retornou erro HTTP ${res.status}.` };
    }
    const data = await res.json();
    const rawText = data?.candidates?.[0]?.content?.parts?.[0]?.text || "";
    const parsed = JSON.parse(rawText);
    const check = validateStructuredAction(parsed, pluginRegistry);
    if (!check.valid) {
      return { status: "denied", reply: `Ação do Gemini bloqueada pelo schema: ${check.reason}` };
    }
    return { status: "ok", action: check.action, plugin: check.plugin };
  } catch (err) {
    return {
      status: "offline",
      reply: "Estou offline ou sem conexão com o Gemini no momento.",
      detail: String(err?.message || err),
    };
  }
}

export function resetGeminiModelCache() {
  cachedResolvedModel = null;
}
