import { validateStructuredAction } from "../schema.js";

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

  const systemPrompt = [
    "Você é o interpretador de intenções de um assistente pessoal.",
    "Responda EXCLUSIVAMENTE com um JSON válido no formato:",
    '{"pluginName":"<nome_do_plugin>","args":{},"reply":"<resposta curta em português>"}',
    "Use apenas um plugin existente da lista abaixo. Não inclua markdown.",
    `Plugins disponíveis: ${JSON.stringify(pluginCatalog)}`,
  ].join("\n");

  const body = {
    contents: [{ role: "user", parts: [{ text: `${systemPrompt}\n\nPedido: ${transcript}` }] }],
    generationConfig: { responseMimeType: "application/json", temperature: 0.1 },
  };
  const bodyStr = JSON.stringify(body);
  const model = encodeURIComponent(gemCfg.model || "gemini-2.5-flash");
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`;

  egressLogger.log({
    destination: url,
    category: "gemini_api",
    byteCount: Buffer.byteLength(bodyStr, "utf8"),
    summary: `Interpretação de comando (${transcript.length} chars)`,
    authorizedByVoice: privacyAuthorized,
  });

  try {
    const res = await fetchFn(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-goog-api-key": apiKey,
      },
      body: bodyStr,
      signal: AbortSignal.timeout(10000),
    });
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
