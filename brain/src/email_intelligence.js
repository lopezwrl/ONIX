/**
 * Email & News Intelligence Engine ("Cérebro de Triagem"):
 * Classifies emails into spam, ad_promo, important, news_relevant, or general,
 * using deterministic heuristics, Gmail/Outlook signals, and user interest memory.
 */

const SPAM_PATTERNS = [
  /\b(ganhe\s+dinheiro|renda\s+extra\s+f[aá]cil|pix\s+premiado|pr[eê]mio\s+acumulado|voc[eê]\s+foi\s+sorteado)\b/i,
  /\b(cassino|aposta\s+esportiva|tigrinho|loteria|cripto\s+gr[aá]tis|bitcoin\s+dobrado)\b/i,
  /\b(conta\s+(?:ser[aá]\s+)?bloqueada|atualize\s+seus\s+dados|clique\s+aqui\s+urgente|valida[çc][aã]o\s+obrigat[oó]ria|sua\s+senha\s+expira)\b/i,
  /\b(empr[eê]stimo\s+(?:pr[eé]-?)?aprovado|limpe\s+seu\s+nome|heran[çc]a\s+milion[aá]ria|viagra|cialis)\b/i,
];

const AD_PROMO_PATTERNS = [
  /\b(cupom|desconto|%\s*off|black\s*friday|cyber\s*monday|compre\s*agora|oferta\s+imperd[ií]vel|promo[çc][aã]o)\b/i,
  /\b(frete\s+gr[aá]tis|liquida[çc][aã]o|volte\s+e\s+veja|[uú]ltimas\s+horas|s[oó]\s+hoje|aproveite\s+j[aá]|cashback)\b/i,
  /\b(queima\s+de\s+estoque|sald[aã]o|mega\s+oferta|pre[çc]o\s+baixo|descontos?\s+de\s+at[eé]|assine\s+agora)\b/i,
  /\b(shopee|shein|aliexpress|magalu|mercado\s*livre\s+ofertas|temu|amazon\s+ofertas|ifood\s+cupom)\b/i,
];

const IMPORTANT_PATTERNS = [
  /\b(c[oó]digo\s+de\s+verifica[çc][aã]o|verification\s+code|2fa|otp|token\s+de\s+acesso|github|alerta\s+de\s+seguran[çc]a|login\s+detectado)\b/i,
  /\b(reserva|hotel|check-?in|check-?out|passagem|voo|embarque|hospedagem|itiner[aá]rio|ingresso)\b/i,
  /\b(fatura|boleto|comprovante|nota\s+fiscal|pagamento\s+confirmado|pix\s+recebido|transfer[eê]ncia|banco|extrato)\b/i,
  /\b(consulta|exame|m[eé]dico|dentista|agendamento|compromisso|reuni[aã]o|convite|entrevista|vaga|contrato)\b/i,
  /\b(pedido\s+enviado|saiu\s+para\s+entrega|rastreio|entrega\s+prevista|urgente|importante)\b/i,
];

const NEWS_PATTERNS = [
  /\b(not[ií]cia|not[ií]cias|resumo\s+di[aá]rio|manchete|boletim|atualiza[çc][aã]o|lan[çc]amento|relat[oó]rio|newsletter|digest)\b/i,
];

function normalizeForMatch(text) {
  return String(text || "")
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "");
}

function matchesAny(text, patterns) {
  return patterns.some((re) => re.test(text));
}

/**
 * Classifies a single email item.
 * @param {object} item
 * @param {object} [preferences] - { interests: string[], vipSenders: string[], blockedSenders: string[] }
 */
export function classifyEmailItem(item, preferences = {}) {
  const sender = String(item?.sender || "");
  const subject = String(item?.subject || "");
  const snippet = String(item?.snippet || "");
  const labels = Array.isArray(item?.labels) ? item.labels : [];
  const hasUnsubscribe = Boolean(item?.listUnsubscribe);

  const combined = `${sender} ${subject} ${snippet}`;
  const normCombined = normalizeForMatch(combined);
  const normSender = normalizeForMatch(sender);

  const interests = Array.isArray(preferences?.interests) ? preferences.interests : [];
  const vipSenders = Array.isArray(preferences?.vipSenders) ? preferences.vipSenders : [];
  const blockedSenders = Array.isArray(preferences?.blockedSenders) ? preferences.blockedSenders : [];

  const isStarred = Boolean(item?.isStarred) || labels.includes("STARRED");
  const isImportantLabel = Boolean(item?.isImportant) || labels.includes("IMPORTANT");
  const isGmailSpam = labels.includes("SPAM");
  const isGmailPromo = labels.includes("CATEGORY_PROMOTIONS");
  const isGmailSocial = labels.includes("CATEGORY_SOCIAL");

  const isBlocked = blockedSenders.some((b) => b && normSender.includes(normalizeForMatch(b)));
  const isVip = vipSenders.some((v) => v && normSender.includes(normalizeForMatch(v)));
  const matchedInterest = interests.find((topic) => topic && normCombined.includes(normalizeForMatch(topic)));

  // 1. Blocked or Spam first (unless explicitly starred/VIP)
  if (isBlocked) {
    return {
      ...item,
      category: "spam",
      importanceScore: 0,
      reason: "remetente bloqueado",
      isSpam: true,
      isAd: false,
      isImportant: false,
      isRelevantNews: false,
    };
  }

  if (isGmailSpam || (!isStarred && !isVip && matchesAny(combined, SPAM_PATTERNS))) {
    return {
      ...item,
      category: "spam",
      importanceScore: 5,
      reason: "spam ou golpe suspeito",
      isSpam: true,
      isAd: false,
      isImportant: false,
      isRelevantNews: false,
    };
  }

  // 2. Important personal/transactional/security/reservation emails
  const hasImportantSignal = matchesAny(combined, IMPORTANT_PATTERNS);
  if (isVip || isStarred || hasImportantSignal) {
    const score = (isVip ? 40 : 0) + (isStarred ? 30 : 0) + (hasImportantSignal ? 55 : 0) + (isImportantLabel ? 15 : 0);
    return {
      ...item,
      category: "important",
      importanceScore: Math.min(100, Math.max(85, score)),
      reason: isVip ? "remetente VIP" : hasImportantSignal ? "assunto crítico ou reserva/segurança" : "marcado com estrela",
      isSpam: false,
      isAd: false,
      isImportant: true,
      isRelevantNews: false,
    };
  }

  // 3. Ads / Promotions / Marketing noise
  const hasAdSignal = matchesAny(combined, AD_PROMO_PATTERNS);
  if (isGmailPromo || (hasAdSignal && !matchedInterest) || (isGmailSocial && !matchedInterest)) {
    return {
      ...item,
      category: "ad_promo",
      importanceScore: 15,
      reason: isGmailSocial ? "notificação social" : "anúncio ou promoção",
      isSpam: false,
      isAd: true,
      isImportant: false,
      isRelevantNews: false,
    };
  }

  // 4. Relevant News (matches user interests, or clean news digest without promo noise)
  const isNewsLike = matchesAny(combined, NEWS_PATTERNS) || hasUnsubscribe;
  if (matchedInterest) {
    return {
      ...item,
      category: "news_relevant",
      importanceScore: 80,
      reason: `notícia de interesse (${matchedInterest})`,
      isSpam: false,
      isAd: false,
      isImportant: false,
      isRelevantNews: true,
    };
  }

  if (hasUnsubscribe && !isImportantLabel) {
    // Generic newsletter/marketing without user interest match
    if (isNewsLike && !hasAdSignal) {
      return {
        ...item,
        category: "ad_promo",
        importanceScore: 25,
        reason: "newsletter genérica",
        isSpam: false,
        isAd: true,
        isImportant: false,
        isRelevantNews: false,
      };
    }
    return {
      ...item,
      category: "ad_promo",
      importanceScore: 20,
      reason: "lista promocional/informativa",
      isSpam: false,
      isAd: true,
      isImportant: false,
      isRelevantNews: false,
    };
  }

  // 5. General / Primary non-promo email
  return {
    ...item,
    category: isImportantLabel ? "important" : "general",
    importanceScore: isImportantLabel ? 72 : 55,
    reason: isImportantLabel ? "marcado como importante" : "mensagem direta",
    isSpam: false,
    isAd: false,
    isImportant: isImportantLabel,
    isRelevantNews: false,
  };
}

/**
 * Classifies and prioritizes a batch of emails.
 */
export function classifyEmails(items = [], preferences = {}) {
  const classified = (Array.isArray(items) ? items : []).map((it) => classifyEmailItem(it, preferences));

  const importantAndNews = classified
    .filter((it) => !it.isSpam && !it.isAd)
    .sort((a, b) => b.importanceScore - a.importanceScore);

  const filteredAds = classified.filter((it) => it.isAd);
  const filteredSpam = classified.filter((it) => it.isSpam);

  return {
    classified,
    importantAndNews,
    filteredAds,
    filteredSpam,
    stats: {
      total: classified.length,
      importantCount: classified.filter((it) => it.category === "important").length,
      newsCount: classified.filter((it) => it.category === "news_relevant").length,
      generalCount: classified.filter((it) => it.category === "general").length,
      adsCount: filteredAds.length,
      spamCount: filteredSpam.length,
    },
  };
}
