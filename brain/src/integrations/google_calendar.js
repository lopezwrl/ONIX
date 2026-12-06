import crypto from "node:crypto";

/**
 * Official Google Calendar & Tasks OAuth 2.0 integration (read/create reminders).
 * Stores no passwords; uses bearer token from OS vault.
 */
export function buildCalendarOAuthUrl({
  clientId,
  redirectUri = "http://127.0.0.1:8789/oauth/calendar/callback",
}) {
  if (!clientId) throw new Error("Google Calendar client_id não configurado.");
  const verifier = crypto.randomBytes(32).toString("base64url");
  const challenge = crypto.createHash("sha256").update(verifier).digest("base64url");
  const state = crypto.randomBytes(16).toString("hex");
  const params = new URLSearchParams({
    client_id: clientId,
    redirect_uri: redirectUri,
    response_type: "code",
    scope: "https://www.googleapis.com/auth/calendar.events https://www.googleapis.com/auth/tasks",
    state,
    code_challenge: challenge,
    code_challenge_method: "S256",
    access_type: "offline",
    prompt: "consent",
  });
  return {
    url: `https://accounts.google.com/o/oauth2/v2/auth?${params.toString()}`,
    verifier,
    state,
  };
}

export async function listTodayEvents({
  accessToken = process.env.GOOGLE_CALENDAR_OAUTH_TOKEN,
  egressLogger,
  fetchFn = fetch,
}) {
  if (!accessToken) {
    return { status: "error", reply: "Google Agenda não conectada via OAuth." };
  }
  const now = new Date();
  const start = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 0, 0, 0).toISOString();
  const end = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 23, 59, 59).toISOString();
  const url = `https://www.googleapis.com/calendar/v3/calendars/primary/events?timeMin=${encodeURIComponent(start)}&timeMax=${encodeURIComponent(end)}&singleEvents=true&orderBy=startTime`;

  egressLogger.log({
    destination: "https://www.googleapis.com/calendar/v3/calendars/primary/events",
    category: "google_calendar_read",
    summary: "Consulta de compromissos de hoje",
    authorizedByVoice: true,
  });

  try {
    const res = await fetchFn(url, {
      headers: { Authorization: `Bearer ${accessToken}` },
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) return { status: "error", reply: `Google Agenda retornou HTTP ${res.status}.` };
    const data = await res.json();
    const items = Array.isArray(data.items) ? data.items : [];
    if (!items.length) {
      return { status: "ok", reply: "Você não tem compromissos marcados para hoje." };
    }
    const list = items.slice(0, 5).map((e) => e.summary || "Evento sem título");
    return { status: "ok", reply: `Sua agenda de hoje: ${list.join("; ")}.` };
  } catch {
    return { status: "offline", reply: "Sem internet para consultar sua agenda agora." };
  }
}

export async function createReminderTask({
  title,
  accessToken = process.env.GOOGLE_CALENDAR_OAUTH_TOKEN,
  egressLogger,
  fetchFn = fetch,
}) {
  if (!accessToken) {
    return { status: "error", reply: "Google Tarefas/Agenda não conectada via OAuth." };
  }
  const cleanTitle = String(title || "").trim().slice(0, 200);
  if (!cleanTitle) {
    return { status: "error", reply: "Diga o título do lembrete." };
  }
  const url = "https://tasks.googleapis.com/tasks/v1/lists/@default/tasks";
  const body = JSON.stringify({ title: cleanTitle });
  egressLogger.log({
    destination: url,
    category: "google_tasks_write",
    byteCount: Buffer.byteLength(body, "utf8"),
    summary: `Criação de lembrete (${cleanTitle})`,
    authorizedByVoice: true,
  });

  try {
    const res = await fetchFn(url, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${accessToken}`,
        "Content-Type": "application/json",
      },
      body,
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) return { status: "error", reply: `Google Tarefas retornou HTTP ${res.status}.` };
    return { status: "ok", reply: `Lembrete criado para seu celular: ${cleanTitle}.` };
  } catch {
    return { status: "offline", reply: "Sem internet para criar o lembrete." };
  }
}
