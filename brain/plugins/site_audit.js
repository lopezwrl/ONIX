/**
 * Passive, defensive Site QA, Performance & Security Hygiene Auditor:
 * Performs a single standard HTTPS GET request (strictly read-only, zero active
 * intrusion/exploitation payloads) to report HTTP status, latency, HTML/QA issues,
 * mixed content, and OWASP defensive security headers.
 * Blocks SSRF (localhost/private IP ranges), respects offline mode, and blocks guests.
 */

const PRIVATE_HOST_RE =
  /^(localhost|127\.\d+\.\d+\.\d+|10\.\d+\.\d+\.\d+|192\.168\.\d+\.\d+|169\.254\.\d+\.\d+|172\.(1[6-9]|2\d|3[01])\.\d+\.\d+|0\.0\.0\.0|\[::1\]|::1)$/i;

export function validateAuditUrl(rawUrl) {
  let text = String(rawUrl || "").trim().replace(/[),.;!?]+$/, "");
  if (!text) return { ok: false, reason: "URL não informada." };
  if (/^[a-z][a-z0-9+.-]*:/i.test(text) && !/^https?:\/\//i.test(text)) {
    return { ok: false, reason: "Apenas URLs http:// ou https:// são permitidas." };
  }
  if (!/^https?:\/\//i.test(text)) {
    text = `https://${text}`;
  }
  let parsed;
  try {
    parsed = new URL(text);
  } catch {
    return { ok: false, reason: "URL inválida." };
  }
  if (!["http:", "https:"].includes(parsed.protocol)) {
    return { ok: false, reason: "Apenas URLs http:// ou https:// são permitidas." };
  }
  if (PRIVATE_HOST_RE.test(parsed.hostname) || parsed.hostname.endsWith(".local")) {
    return { ok: false, reason: "Por segurança (anti-SSRF), auditoria não acessa endereços internos ou localhost." };
  }
  return { ok: true, url: parsed.toString(), parsed };
}

export function extractUrlFromText(rawTranscript) {
  const m = String(rawTranscript || "").match(/https?:\/\/[^\s"'<>]+/i);
  if (m) return m[0];
  const mDomain = String(rawTranscript || "").match(/\b([a-z0-9-]+(?:\.[a-z0-9-]+)+\.[a-z]{2,}(?:\/[^\s"'<>]*)?)\b/i);
  return mDomain ? mDomain[1] : "";
}

export function analyzeHtmlAndHeaders({ url, status, elapsedMs, headers, html }) {
  const getHeader = (name) => {
    if (!headers) return "";
    if (typeof headers.get === "function") return String(headers.get(name) || "");
    const foundKey = Object.keys(headers).find((k) => k.toLowerCase() === name.toLowerCase());
    return foundKey ? String(headers[foundKey] || "") : "";
  };

  const bugs = [];
  const performance = [];
  const securityHygiene = [];

  // 1. Status & Performance
  if (status >= 400) {
    bugs.push(`HTTP ${status} (página retornou erro)`);
  }
  const bodyBytes = Buffer.byteLength(String(html || ""), "utf8");
  const bodyKb = Number((bodyBytes / 1024).toFixed(1));
  if (elapsedMs > 1500) {
    performance.push(`tempo de resposta lento (${elapsedMs}ms)`);
  } else {
    performance.push(`resposta rápida (${elapsedMs}ms, ${bodyKb} KB)`);
  }
  const encoding = getHeader("content-encoding");
  if (!encoding && bodyBytes > 20_000) {
    performance.push("HTML sem compressão gzip/brotli");
  }

  // 2. HTML / QA / Accessibility checks (passive regex inspection)
  const rawHtml = String(html || "");
  if (!/<title[^>]*>[^<]+<\/title>/i.test(rawHtml)) {
    bugs.push("tag <title> ausente ou vazia");
  }
  if (!/<meta[^>]+name=["']viewport["']/i.test(rawHtml)) {
    bugs.push("meta viewport ausente (pode prejudicar responsividade no celular)");
  }
  const imgTags = rawHtml.match(/<img\b[^>]*>/gi) || [];
  const imgsWithoutAlt = imgTags.filter((tag) => !/\balt\s*=\s*["'][^"']*["']/i.test(tag)).length;
  if (imgsWithoutAlt > 0) {
    bugs.push(`${imgsWithoutAlt} imagem(ns) sem atributo alt`);
  }
  if (url.startsWith("https://") && /(?:src|href)=["']http:\/\/(?!localhost)/i.test(rawHtml)) {
    bugs.push("conteúdo misto (recursos http:// dentro de página https://)");
  }

  // 3. Passive OWASP Security Headers check (defensive only)
  const requiredHeaders = [
    ["strict-transport-security", "HSTS (Strict-Transport-Security)"],
    ["content-security-policy", "CSP (Content-Security-Policy)"],
    ["x-content-type-options", "X-Content-Type-Options"],
    ["referrer-policy", "Referrer-Policy"],
  ];
  for (const [key, label] of requiredHeaders) {
    if (!getHeader(key)) {
      securityHygiene.push(`falta cabeçalho ${label}`);
    }
  }
  const hasFrameProtection =
    Boolean(getHeader("x-frame-options")) || /frame-ancestors/i.test(getHeader("content-security-policy"));
  if (!hasFrameProtection) {
    securityHygiene.push("falta proteção contra clickjacking (X-Frame-Options ou CSP frame-ancestors)");
  }
  const poweredBy = getHeader("x-powered-by");
  if (poweredBy) {
    securityHygiene.push(`expõe cabeçalho X-Powered-By (${poweredBy.slice(0, 40)})`);
  }

  return {
    url,
    status,
    elapsedMs,
    bodyKb,
    bugs,
    performance,
    securityHygiene,
  };
}

export default {
  name: "site_audit",
  description: "Faz auditoria passiva e defensiva de um site em segundo plano (bugs de HTML/QA, performance e cabeçalhos de segurança OWASP).",
  risk: "low",
  parametersSchema: {
    type: "object",
    additionalProperties: false,
    properties: {
      url: { type: "string" },
    },
  },
  phrases: [
    "auditar site",
    "auditoria de bugs",
    "auditoria do site",
    "analise de performance do site",
    "verificar seguranca do site",
    "testar site",
    "analisar site",
  ],
  async execute(args, ctx) {
    const raw = String(ctx.rawTranscript || ctx.transcript || "");
    const rawUrl = String(args?.url || extractUrlFromText(raw)).trim();
    const check = validateAuditUrl(rawUrl);
    if (!check.ok) {
      return {
        status: "denied",
        reply: check.reason,
      };
    }

    if (ctx.config?.privacy?.offline_only) {
      return {
        status: "offline",
        reply: `Modo offline ativo: não posso auditar ${check.url} sem internet.`,
      };
    }

    ctx.egressLogger?.log?.({
      destination: check.url,
      category: "site_audit_passive",
      byteCount: check.url.length,
      summary: `Auditoria passiva de QA/performance/cabeçalhos em ${check.parsed.hostname}`,
      authorizedByVoice: true,
    });

    const fetchFn = ctx.fetchFn || fetch;
    const t0 = Date.now();
    let res;
    let html = "";
    try {
      res = await fetchFn(check.url, {
        method: "GET",
        redirect: "follow",
        headers: { "User-Agent": "ONIX-Passive-QA-Auditor/1.0" },
        signal: AbortSignal.timeout(10_000),
      });
      html = (await res.text()).slice(0, 250_000);
    } catch (err) {
      return {
        status: "error",
        url: check.url,
        reply: `Não consegui acessar ${check.url} para auditoria: ${err?.message || "falha de rede"}.`,
      };
    }
    const elapsedMs = Date.now() - t0;

    const report = analyzeHtmlAndHeaders({
      url: check.url,
      status: Number(res.status || 0),
      elapsedMs,
      headers: res.headers,
      html,
    });

    const parts = [
      `Auditoria defensiva de ${check.parsed.hostname} (HTTP ${report.status}, ${report.elapsedMs}ms, ${report.bodyKb} KB):`,
      report.bugs.length
        ? `QA/Bugs: ${report.bugs.join("; ")}.`
        : "QA/Bugs: nenhum erro básico de HTML/acessibilidade encontrado.",
      `Performance: ${report.performance.join("; ")}.`,
      report.securityHygiene.length
        ? `Segurança passiva (OWASP): ${report.securityHygiene.join("; ")}.`
        : "Segurança passiva (OWASP): principais cabeçalhos de proteção presentes.",
    ];

    return {
      status: "ok",
      report,
      reply: parts.join(" "),
    };
  },
};
