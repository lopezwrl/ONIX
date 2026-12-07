import crypto from "node:crypto";

/**
 * Official OAuth 2.0 helper and read-first Email API client (Gmail / Outlook).
 * Never requests, reads, or stores user passwords.
 */
export function buildOAuthPkceRequest({
  provider = "gmail",
  clientId,
  redirectUri = "http://127.0.0.1:8789/oauth/callback",
  allowSend = false,
}) {
  if (!clientId) {
    throw new Error("OAuth client_id não configurado.");
  }
  const verifier = crypto.randomBytes(32).toString("base64url");
  const challenge = crypto.createHash("sha256").update(verifier).digest("base64url");
  const state = crypto.randomBytes(16).toString("hex");

  const isOutlook = provider === "outlook";
  const authEndpoint = isOutlook
    ? "https://login.microsoftonline.com/common/oauth2/v2.0/authorize"
    : "https://accounts.google.com/o/oauth2/v2/auth";

  const scope = isOutlook
    ? allowSend
      ? "offline_access Mail.Read Mail.Send"
      : "offline_access Mail.Read"
    : allowSend
      ? "https://www.googleapis.com/auth/gmail.readonly https://www.googleapis.com/auth/gmail.send"
      : "https://www.googleapis.com/auth/gmail.readonly";

  const params = new URLSearchParams({
    client_id: clientId,
    redirect_uri: redirectUri,
    response_type: "code",
    scope,
    state,
    code_challenge: challenge,
    code_challenge_method: "S256",
  });
  if (!isOutlook) {
    params.set("access_type", "offline");
    params.set("prompt", "consent");
  }
  return { url: `${authEndpoint}?${params.toString()}`, verifier, state, scope };
}

export async function fetchUnreadSummary({
  provider = "gmail",
  accessToken = process.env.EMAIL_OAUTH_TOKEN,
  maxSubjects = 3,
  searchQuery = "",
  egressLogger,
  fetchFn = fetch,
}) {
  if (!accessToken) {
    return {
      status: "error",
      reply: "Conta de e-mail não conectada via OAuth.",
    };
  }

  try {
    if (provider === "outlook") {
      const filterPart = searchQuery
        ? `$search=${encodeURIComponent(`"${searchQuery}"`)}&$top=${maxSubjects}`
        : `$filter=isRead eq false&$top=${maxSubjects}`;
      const url = `https://graph.microsoft.com/v1.0/me/mailFolders/inbox/messages?${filterPart}&$select=subject,from,bodyPreview`;
      egressLogger.log({
        destination: url,
        category: "email_oauth_read",
        summary: searchQuery ? `Busca de e-mails (${searchQuery}) (Outlook)` : "Consulta de e-mails não lidos (Outlook)",
        authorizedByVoice: true,
      });
      const res = await fetchFn(url, {
        headers: { Authorization: `Bearer ${accessToken}` },
        signal: AbortSignal.timeout(8000),
      });
      if (!res.ok) return { status: "error", reply: `Erro na API do Outlook (${res.status}).` };
      const json = await res.json();
      const items = Array.isArray(json.value) ? json.value : [];
      return {
        status: "ok",
        unreadCount: items.length,
        subjects: items.map((m) => m.subject || "(sem assunto)"),
        previews: items.map((m) => m.bodyPreview || ""),
      };
    }

    const q = searchQuery ? `q=${encodeURIComponent(searchQuery)}` : "q=is:unread";
    const listUrl = `https://gmail.googleapis.com/gmail/v1/users/me/messages?${q}&maxResults=${maxSubjects}`;
    egressLogger.log({
      destination: listUrl,
      category: "email_oauth_read",
      summary: searchQuery ? `Busca de e-mails (${searchQuery}) (Gmail)` : "Consulta de e-mails não lidos (Gmail)",
      authorizedByVoice: true,
    });
    const listRes = await fetchFn(listUrl, {
      headers: { Authorization: `Bearer ${accessToken}` },
      signal: AbortSignal.timeout(8000),
    });
    if (!listRes.ok) return { status: "error", reply: `Erro na API do Gmail (${listRes.status}).` };
    const listData = await listRes.json();
    const messages = Array.isArray(listData.messages) ? listData.messages : [];
    const unreadCount = Number(listData.resultSizeEstimate ?? messages.length);

    const subjects = [];
    const previews = [];
    for (const msg of messages.slice(0, maxSubjects)) {
      const msgUrl = `https://gmail.googleapis.com/gmail/v1/users/me/messages/${encodeURIComponent(msg.id)}?format=metadata&metadataHeaders=Subject`;
      egressLogger.log({
        destination: msgUrl,
        category: "email_oauth_read",
        summary: "Leitura de cabeçalho Subject (Gmail)",
        authorizedByVoice: true,
      });
      const mRes = await fetchFn(msgUrl, {
        headers: { Authorization: `Bearer ${accessToken}` },
        signal: AbortSignal.timeout(8000),
      });
      if (mRes.ok) {
        const mJson = await mRes.json();
        const subjHeader = (mJson?.payload?.headers || []).find((h) => h.name?.toLowerCase() === "subject");
        subjects.push(subjHeader?.value || "(sem assunto)");
        if (mJson?.snippet) previews.push(mJson.snippet);
      }
    }
    return { status: "ok", unreadCount, subjects, previews };
  } catch (err) {
    return {
      status: "offline",
      reply: "Sem internet para acessar seus e-mails agora.",
      detail: String(err?.message || err),
    };
  }
}

export async function sendEmailOAuth({
  to,
  subject,
  bodyText,
  accessToken = process.env.EMAIL_OAUTH_TOKEN,
  egressLogger,
  fetchFn = fetch,
}) {
  if (!accessToken) {
    return { status: "error", reply: "Conta de e-mail não conectada via OAuth." };
  }
  const safeTo = String(to ?? "").replace(/[\r\n]+/g, "").trim();
  const safeSubject = String(subject ?? "").replace(/[\r\n]+/g, "").trim();
  const rawMime = [
    `To: ${safeTo}`,
    `Subject: ${safeSubject}`,
    "Content-Type: text/plain; charset=utf-8",
    "",
    bodyText,
  ].join("\r\n");
  const encoded = Buffer.from(rawMime, "utf8").toString("base64url");
  const url = "https://gmail.googleapis.com/gmail/v1/users/me/messages/send";

  egressLogger.log({
    destination: url,
    category: "email_oauth_send",
    byteCount: encoded.length,
    summary: `Envio autorizado de e-mail para ${safeTo}`,
    authorizedByVoice: true,
  });

  try {
    const res = await fetchFn(url, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${accessToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ raw: encoded }),
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) return { status: "error", reply: `Falha ao enviar e-mail (${res.status}).` };
    return { status: "ok", reply: `E-mail enviado para ${safeTo}.` };
  } catch {
    return { status: "offline", reply: "Sem internet para enviar o e-mail." };
  }
}
