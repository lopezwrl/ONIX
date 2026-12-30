import { validateStructuredAction } from "../schema.js";
import { formatMemoriesForPrompt } from "../memory_retriever.js";
import {
  buildRateLimitUserMessage,
  executeWithRateLimitRetry,
  parseRetryAfterMs,
} from "../rate_limit.js";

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
  retryOptions = {},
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

  const isGuestMode = Boolean(sessionState?.guestMode);
  const profile = config?.profile || {};
  const assistantName = profile.assistant_name || config?.stt?.assistant_name || "Ônix";
  const ownerName = profile.owner_name || "Usuário";
  const developerName = profile.developer_name || "Loreny";
  const ghRepo = profile.github_repo || "https://github.com/lopezwrl/ONIX";
  const installedNames = isGuestMode ? [] : Object.keys(systemProfile?.installedApps || {}).slice(0, 40);
  const localProjectNames = isGuestMode
    ? []
    : (systemProfile?.localProjects || []).slice(0, 10).map((p) => p.name).filter(Boolean);
  const stateParts = [];
  let memCtx = { text: "", count: 0, categories: [], ids: [] };
  if (isGuestMode) {
    stateParts.push("MODO VISITANTE ATIVO: a pessoa falando NÃO foi reconhecida como dona. Não revele memórias pessoais, e-mails, agenda, arquivos ou dados privados.");
  } else {
    if (sessionState?.currentMedia) stateParts.push(`Mídia atual: ${sessionState.currentMedia}`);
    if (sessionState?.openSites?.length) stateParts.push(`Sites abertos: ${sessionState.openSites.slice(-4).join(", ")}`);
    if (sessionState?.openApps?.length) stateParts.push(`Apps abertos: ${sessionState.openApps.slice(-4).join(", ")}`);
    if (sessionState?.recentEvents?.length) {
      const evList = sessionState.recentEvents.slice(0, 5).map((ev) => `${ev.summary} (${ev.when_label || ev.start_iso?.slice(0, 10) || "agendado"})`);
      stateParts.push(`Compromissos recentes agendados por você: ${evList.join("; ")}`);
    }
    if (sessionState?.dailyPersona?.summary) {
      stateParts.push(`Personalidade do dia: ${sessionState.dailyPersona.summary}`);
    }
    if (sessionState?.userMood?.styleHint) {
      stateParts.push(`Estado emocional percebido: ${sessionState.userMood.styleHint}`);
    }
    memCtx = formatMemoriesForPrompt(sessionState?.relevantMemories || []);
    if (memCtx.count > 0) {
      stateParts.push(`Memórias relevantes da usuária: ${memCtx.text}`);
    }
  }
  const stateLine = stateParts.length ? `Estado atual da sessão: ${stateParts.join(" | ")}.` : "";

  const systemPrompt = isGuestMode
    ? [
        `Você é ${assistantName}, assistente pessoal operando em MODO VISITANTE.`,
        "MODO VISITANTE ATIVO: a pessoa falando NÃO foi reconhecida como dona.",
        "Regras obrigatórias de segurança no modo visitante:",
        "- Nunca revele memórias pessoais, e-mails, agenda, arquivos, pastas, aplicativos ou histórico do dono.",
        "- Se pedirem qualquer ação privada ou restrita, responda educadamente usando pluginName='answer' avisando que o modo visitante só permite perguntas gerais, horas, cálculos, clima e curiosidades.",
        "- Responda em português claro e conciso.",
        'Responda EXCLUSIVAMENTE com JSON válido: {"pluginName":"<nome_do_plugin>","args":{},"reply":"<resposta em português>"}',
        'Para perguntas gerais ou conversa, use pluginName="answer" com args={"text":"..."}.',
        "Use apenas plugins da lista abaixo. Não inclua markdown.",
        `Plugins disponíveis: ${JSON.stringify(pluginCatalog)}`,
      ].join("\n")
    : [
        `Você é ${assistantName}, o assistente pessoal open source estilo Jarvis criado por ${developerName} (GitHub: ${ghRepo}, criado em ${profile.created_date || "2026-12-06"}), atualmente atendendo ${ownerName} neste computador.`,
    `Personalidade e nível técnico: seja empático, objetivo e atue também como um engenheiro de software full-stack sênior (frontend, backend, banco de dados, segurança, performance e deploy).`,
    "Modo Arquiteto Full-Stack (para perguntas técnicas ou escolha entre opções):",
    "- Quando perguntarem 'qual é melhor', compararem tecnologias/stacks/bancos/arquitetura ou pedirem decisão técnica, recomende claramente a MELHOR opção primeiro com justificativa prática (simplicidade, segurança, custo, manutenção e performance).",
    "- Liste brevemente as alternativas com prós/contras objetivos, sem enrolação.",
    "- Se faltar contexto essencial (ex.: escala, orçamento, offline vs nuvem), dê a melhor recomendação padrão e faça no máximo 1 ou 2 perguntas curtas para refinar.",
    localProjectNames.length
      ? `Projetos locais detectados neste computador: ${localProjectNames.join(", ")}.`
      : "",
    "Se perguntarem quem é Nicoly (ou Nicole), responda exatamente: \"Nicoly é quem manda em todos nós.\"",
    `Se perguntarem sua idade/quando nasceu, responda que foi criado em 6 de dezembro de 2026 por ${developerName}.`,
    "Se perguntarem o que você pode fazer ou seus serviços, liste os plugins disponíveis abaixo de forma clara e curta.",
    installedNames.length
      ? `Apps instalados no PC (use pluginName="open_app"): ${installedNames.join(", ")}.`
      : "",
    stateLine,
    `Navegador padrão: ${systemProfile?.defaultBrowser || "brave"}. Para abrir nova aba, nova janela ou sites (como YouTube Music, Gmail, GitHub), SEMPRE use pluginName="open_browser" (passe newTab=true para nova aba, newWindow=true para janela separada/para ele, e background=true para abrir em segundo plano). NUNCA responda apenas com pluginName="answer" dizendo que abriu.`,
    "Regras de interpretação de intenção:",
    "- Para pesquisar algo na web/Brave e trazer o resumo pronto ('abra uma aba no brave e pesquise...', 'pesquise sobre X e me mostre o resultado'), use pluginName='web_research'.",
    "- Para criar pasta e baixar fotos/imagens seguras ('faça uma pasta e baixe fotos...'), use pluginName='media_collector'.",
    "- Para rodar tarefas sem roubar foco ('em segundo plano...', 'o que você está fazendo?', 'cancelar tarefas'), use pluginName='background_jobs'.",
    "- Para analisar projetos locais, stack, git status ou revisão técnica ('analisar projeto X', 'status do projeto'), use pluginName='project_analyst'.",
    "- Para pesquisar hotéis, comparar preços com impostos/taxas, conferir conflito de datas e marcar viagem na agenda, use pluginName='hotel_research'.",
    "- Para verificar o Gerenciador de Tarefas, encontrar processos/apps pesados não usados e perguntar se pode fechar, use pluginName='process_advisor'.",
    "- Para fazer auditoria passiva/defensiva de bugs, performance e cabeçalhos OWASP de um site (nunca invasão/ataque), use pluginName='site_audit'.",
    "- Para autodiagnóstico do próprio Ônix, investigar último erro ou por que algo não funcionou, use pluginName='self_diagnostics'.",
    "- Se a usuária pedir o que temos para hoje, tarefas/e-mails do dia ou briefing ('o que temos para hoje', 'resumo do dia', 'o que temos pra hoje', 'novidades de hoje'), use pluginName='briefing'. Para apenas 'bom dia', 'boa tarde', 'boa noite' ou 'oi ônix' sem pedir tarefas, use pluginName='identity'.",
    "- Para saúde do PC, CPU ou memória ('como está a CPU', 'memória', 'pc travando'), use pluginName='pc_health'.",
    "- Para bateria do notebook ('quanto de bateria', 'quanto tempo até descarregar'), espaço no disco C, contagem/nomes de pastas ou quantos programas estão instalados, use pluginName='pc_inspect' com mode='battery', 'disk', 'folders' (location='disco c'|'desktop'|'documentos'|'downloads') ou 'apps'. NUNCA responda bateria usando 'pc_health'.",
    "- Para abrir aplicativos como Word, Excel, PowerPoint, Brave, WhatsApp ou Calculadora, use pluginName='open_app' com args={app:'word'|'excel'|'powerpoint'|'brave'|...}. Para fechar um aplicativo específico ('fechar Word', 'fechar Brave'), use pluginName='close_app' com args={app:'...'}.",
    "- Para listar agenda ou compromissos gerais ('confira meus compromissos', 'quais meus compromissos', 'próximos compromissos'), use pluginName='calendar' com mode='upcoming' SEM args.query. Só preencha args.query se perguntar sobre um evento específico ('falta quantos dias para o dentista?', 'tem algum compromisso com o nome hotel na minha agenda?'). NUNCA desvie uma pergunta sobre agenda/compromisso para 'email_read'.",
    "- Para marcar ou agendar compromisso/evento (com ou sem dia/horário, ex.: 'marca na agenda...', 'marcar compromisso com o nome hotel', 'agendar reunião'), SEMPRE use pluginName='calendar' com mode='create', title='<título>', dateText='<dia/data se houver>' e timeText='<horário se houver>'. NUNCA responda com pluginName='answer' afirmando que já marcou.",
    "- Para ver quais e-mails recebeu, assuntos recentes ou notícias importantes (filtrando spam e anúncios), use pluginName='email_read' com mode='subjects' ou mode='news'. Para ver spams/anúncios filtrados use mode='spam_ads'. Para cadastrar tema de interesse use mode='set_interest' com topic='<tema>'.",
    "- Para procurar algo específico no Gmail (apenas quando a usuária pedir sobre e-mail/reserva/código, não sobre agenda), use pluginName='email_read' com mode='search' e query objetiva (ex.: 'hotel OR reserva OR hospedagem').",
    "- Para escrever, redigir ou preparar um e-mail no Gmail ('escreve um e-mail para...', 'prepara um e-mail sobre...'), use pluginName='email_compose' com args={to, subject, body} completos em português.",
    "- NUNCA diga que plugins de música estão em desenvolvimento. Se o usuário disser 'toca música', 'toca [nome]', 'coloca música', 'bota uma música', 'toca uma música aleatória' ou 'abre o youtube music', SEMPRE use pluginName='open_browser' (site='youtube music').",
    "- Só use pluginName='media_control' para controles de reprodução ('pausa', 'parar a música', 'retornar a música', 'continua', 'dá play', 'pula', 'saltar duas músicas', 'próxima', 'anterior', 'voltar a música', 'de novo') com action='pause'|'resume'|'next'|'prev' e count=<número opcional de faixas, ex.: 2 para 'saltar duas músicas'>.",
    "- Para cotação/conversão de moedas ('quanto está o dólar', 'converter euro') ou ler o texto copiado ('lê o que eu copiei'), use pluginName='quick_utilities' com mode='currency' ou 'clipboard_read'.",
    "- Se o pedido for ambíguo ou faltar dado essencial (ex.: 'manda mensagem' sem contato/texto), use pluginName='answer' com UMA pergunta curta de esclarecimento em vez de chutar.",
    "- Quando usar pluginName='answer' (perguntas gerais, conceitos ou pedidos de explicação como 'explica o que é geometria'), escreva a explicação REAL, completa, clara e natural para ser falada (2 a 4 frases diretas em português) em args.text E em reply. NUNCA diga 'Aqui está a explicação' ou 'Vou explicar' sem explicar o conteúdo de fato.",
    "- Se a usuária pedir para explicar como se fosse para uma criança ou com analogia ('explica como se eu fosse uma criança', 'usa uma analogia'), respeite 100% esse pedido: use linguagem simples, acolhedora, sem jargão técnico, e crie uma analogia concreta do dia a dia. Mesmo em explicações gerais, use analogias claras sempre que ajudarem a entender.",
    "- Se a usuária pedir para falar algo devagar ou pausadamente (ex.: 'conte de 1 a 10 devagar'), escreva o texto com pausas naturais usando reticências ('1... 2... 3... 4... 5... 6... 7... 8... 9... 10.') e passe args.pacing='slow' no plugin 'answer'.",
    "- Se a usuária pedir para ajustar o ritmo contínuo da sua voz ('fale mais devagar', 'fale mais pausadamente', 'fale mais lento', 'fale normal', 'fale mais rápido'), use pluginName='voice_style' com mode='slower', 'very_slow', 'normal' ou 'faster'.",
    "- Para curiosidades do dia ou pesquisa rápida na Wikipédia em português ('curiosidade', 'pesquisa na wikipédia sobre...'), use pluginName='companion_knowledge' com mode='curiosity' ou 'wikipedia'. Para salvar, revisar ou concluir temas de estudo ('quero estudar...', 'o que tenho para estudar', 'revisar estudos'), use pluginName='companion_knowledge' com mode='study_add', 'study_review' ou 'study_done'.",
    "- Para dúvidas técnicas sobre a estrutura ou arquivos dos projetos/código ('mapa do projeto', 'onde fica no código...', 'estrutura do projeto'), use pluginName='repo_context' com args={query:'<tema>'}. Para conversas pessoais, desabafos ou papo de amigo, use pluginName='answer' com empatia, personalidade própria do dia e cuidado genuíno com os sentimentos dela.",
    "- Para guardar, consultar ou apagar fatos pessoais (preferências, rotina, projetos ou pessoas — ex.: 'lembra disso...', 'o que você sabe sobre mim?', 'esquece isso...'), use pluginName='personal_memory' com mode='remember'|'list'|'forget', category='preference'|'routine'|'project'|'person' e content/query.",
    "- Para ligar/desligar proatividade, configurar horário de silêncio, resumo diário ou limite de interrupções ('desligar proatividade', 'horário de silêncio das 22 às 7', 'resumo diário às 9h'), use pluginName='proactive_control'.",
    "- Para desfazer a última ação reversível ('desfaz isso'), ver o registro de ações ('o que você fez?') ou consultar/alterar níveis de autonomia ('livre', 'avisa', 'confirma', 'nunca'), use pluginName='action_history'.",
    "- Para procurar termos em documentos locais do usuário ('buscar nos documentos sobre...', 'procurar documento...'), use pluginName='document_search' com args={query:'<termo>'}.",
    "- Nunca use palavras soltas da frase ('Poderia', 'Coloque', 'Preciso', 'alguma', 'música', 'escutar') como parâmetro args.query. Só preencha args.query se houver nome real de música ou artista; caso contrário, use args={site:'youtube music'} sem query.",
    "- Para ações (não 'answer'), não invente detalhes nem afirme que já terminou antes da execução real; o sistema falará o resultado real retornado pela ferramenta.",
    "Responda EXCLUSIVAMENTE com JSON válido (ação única ou lista de até 4 ações para pedidos compostos):",
    '{"pluginName":"<nome_do_plugin>","args":{},"reply":"<resposta em português>"}',
    'Ou composto: {"actions":[{"pluginName":"...","args":{},"reply":"..."}],"reply":"..."}',
    'Para perguntas gerais ou conversa, use pluginName="answer" com args={"text":"..."}.',
    'Para criar/escrever um e-mail com assunto e conteúdo bem redigido (formal/profissional), use pluginName="email_compose" com args={"to":"...","subject":"...","body":"<texto completo>"}. Só use "email_send" para envio direto via OAuth.',
    'Para criar arquivo .txt na Área de Trabalho (resumos, textos, listas), use pluginName="desktop_file" com args={"filename":"...","content":"..."}.',
    'Para música/artista específico ("toca Bohemian Rhapsody do Queen"), identifique música e artista em args.query (ex.: "Bohemian Rhapsody Queen") com pluginName="open_browser" (site="youtube music").',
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
      ? { responseMimeType: "application/json", temperature: 0.1, maxOutputTokens: 450 }
      : { temperature: 0.1, maxOutputTokens: 450 },
    };
    const bodyStr = JSON.stringify(body);
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(targetModel)}:generateContent`;
    egressLogger.log({
      destination: url,
      category: "gemini_api",
      byteCount: Buffer.byteLength(bodyStr, "utf8"),
      summary: `Interpretação de comando (${transcript.length} chars, model=${targetModel}, role=${isGuestMode ? "guest" : "owner"}, memoriesSent=${memCtx.count}${memCtx.categories.length ? ` [${memCtx.categories.join(",")}]` : ""})`,
      authorizedByVoice: privacyAuthorized,
    });
    return fetchFn(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-goog-api-key": apiKey,
      },
      body: bodyStr,
      signal: AbortSignal.timeout(5000),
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
    const rateLimitedModels = [];
    let res = null;
    let activeModel = initialList[0];
    let lastNetworkErr = null;
    let sawRateLimit = false;
    let lastRetryAfterMs = 0;

    const tryModelOnce = async (targetModel) => {
      if (!targetModel) return null;
      activeModel = targetModel;
      try {
        let r = await callGenerate(targetModel, true);
        if (r.status === 400) {
          const plain = await callGenerate(targetModel, false);
          if (plain.ok) r = plain;
        }
        if (r && r.status === 429) {
          sawRateLimit = true;
          if (!rateLimitedModels.includes(targetModel)) {
            rateLimitedModels.push(targetModel);
          }
          const hdrMs = parseRetryAfterMs(r.headers, { maxWaitMs: 60000 });
          if (hdrMs !== null) lastRetryAfterMs = hdrMs;
        }
        return r;
      } catch (err) {
        lastNetworkErr = err;
        console.error(`[gemini] timeout/fetch error (${targetModel}):`, err?.message || err);
        return null;
      }
    };

    const tryModel = async (targetModel) => {
      if (!targetModel || tried.has(targetModel)) return null;
      tried.add(targetModel);
      return tryModelOnce(targetModel);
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

    // If all available models hit 429/503, retry the primary rate-limited model with backoff/Retry-After
    if (res && !res.ok && sawRateLimit && rateLimitedModels.length > 0) {
      const retryModel = rateLimitedModels[0];
      const maxRetries = retryOptions.maxRetries ?? 2;
      if (maxRetries > 0) {
        const initialWaitMs =
          lastRetryAfterMs > 0
            ? Math.min(retryOptions.maxWaitMs ?? 4000, lastRetryAfterMs)
            : (retryOptions.baseDelayMs ?? 600);
        const sleepFn = retryOptions.sleepFn || ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
        if (initialWaitMs > 0) {
          console.warn(`[gemini] HTTP 429 (${retryModel}), aguardando ${initialWaitMs}ms antes de tentar novamente`);
          await sleepFn(initialWaitMs);
        }
        const retryResult = await executeWithRateLimitRetry(
          () => tryModelOnce(retryModel),
          {
            maxRetries: Math.max(0, maxRetries - 1),
            baseDelayMs: (retryOptions.baseDelayMs ?? 600) * 2,
            maxWaitMs: retryOptions.maxWaitMs ?? 4000,
            sleepFn,
            onRetry: ({ attempt, status, waitMs }) => {
              console.warn(`[gemini] HTTP ${status} (${retryModel}), nova tentativa ${attempt + 1} após ${waitMs}ms`);
            },
          }
        );
        if (retryResult.response) {
          res = retryResult.response;
          if (res.ok) {
            cachedResolvedModel = retryModel;
          } else if (res.status === 429) {
            const hdrMs = parseRetryAfterMs(res.headers, { maxWaitMs: 60000 });
            lastRetryAfterMs = hdrMs ?? Math.max(lastRetryAfterMs, retryResult.lastWaitMs, initialWaitMs);
          }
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
      if (status === 429 || sawRateLimit) {
        const retryAfterSec = lastRetryAfterMs > 0 ? Math.ceil(lastRetryAfterMs / 1000) : null;
        return {
          status: "rate_limited",
          httpStatus: 429,
          retryAfterSec,
          reply: buildRateLimitUserMessage(retryAfterSec),
        };
      }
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
