import crypto from "node:crypto";
import { sendEmailOAuth } from "./email_oauth.js";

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

export function computeDaysRemaining(startIso, now = new Date()) {
  if (!startIso) return null;
  const target = new Date(startIso);
  if (Number.isNaN(target.getTime())) return null;
  const startDay = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const eventDay = new Date(target.getFullYear(), target.getMonth(), target.getDate());
  return Math.max(0, Math.round((eventDay - startDay) / 86400000));
}

export async function listUpcomingEvents({
  daysAhead = 30,
  query = "",
  maxResults = 10,
  localEvents = [],
  accessToken = process.env.GOOGLE_CALENDAR_OAUTH_TOKEN,
  egressLogger,
  fetchFn = fetch,
  now = new Date(),
} = {}) {
  if (!accessToken) {
    return { status: "error", reply: "Google Agenda não conectada via OAuth.", events: [] };
  }
  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 0, 0, 0);
  const timeMin = startOfToday.toISOString();
  const timeMax = new Date(now.getTime() + Math.max(1, daysAhead) * 86400000).toISOString();
  const url =
    `https://www.googleapis.com/calendar/v3/calendars/primary/events` +
    `?timeMin=${encodeURIComponent(timeMin)}&timeMax=${encodeURIComponent(timeMax)}` +
    `&singleEvents=true&orderBy=startTime&maxResults=${Math.min(25, Math.max(1, maxResults))}`;

  egressLogger?.log({
    destination: "https://www.googleapis.com/calendar/v3/calendars/primary/events",
    category: "google_calendar_read",
    summary: `Consulta de próximos compromissos (${daysAhead} dias)`,
    authorizedByVoice: true,
  });

  try {
    const res = await fetchFn(url, {
      headers: { Authorization: `Bearer ${accessToken}` },
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) return { status: "error", reply: `Google Agenda retornou HTTP ${res.status}.`, events: [] };
    const data = await res.json();
    const rawItems = Array.isArray(data.items) ? data.items : [];
    const norm = (s) =>
      String(s || "")
        .toLowerCase()
        .normalize("NFD")
        .replace(/[\u0300-\u036f]/g, "")
        .trim();
    const normQuery = norm(query);

    const mapEvent = (summaryRaw, startIso, googleId = "") => {
      const daysRemaining = computeDaysRemaining(startIso, now);
      const summary = String(summaryRaw || "Evento sem título");
      const whenLabel =
        daysRemaining === 0
          ? "hoje"
          : daysRemaining === 1
            ? "amanhã"
            : daysRemaining !== null
              ? `em ${daysRemaining} dias`
              : "em breve";
      return { summary, startIso, daysRemaining, whenLabel, googleEventId: googleId };
    };

    const mapped = rawItems.map((e) => {
      const startIso = e?.start?.dateTime || (e?.start?.date ? `${e.start.date}T00:00:00` : "");
      return mapEvent(e?.summary, startIso, String(e?.id || ""));
    });

    // Merge locally remembered events (in case of eventual consistency or all-day boundary)
    for (const loc of Array.isArray(localEvents) ? localEvents : []) {
      const locSummary = String(loc?.summary || "").trim();
      const locStart = String(loc?.start_iso || loc?.startIso || "").trim();
      const locGid = String(loc?.google_event_id || loc?.googleEventId || "").trim();
      if (!locSummary || !locStart) continue;
      const alreadyPresent = mapped.some(
        (m) =>
          (locGid && m.googleEventId && m.googleEventId === locGid) ||
          (norm(m.summary) === norm(locSummary) && m.startIso.slice(0, 10) === locStart.slice(0, 10))
      );
      if (!alreadyPresent) {
        const mappedLoc = mapEvent(locSummary, locStart, locGid);
        if (mappedLoc.daysRemaining === null || mappedLoc.daysRemaining <= daysAhead) {
          mapped.push(mappedLoc);
        }
      }
    }

    const filtered = normQuery
      ? mapped.filter((ev) => {
          const evNorm = norm(ev.summary);
          if (evNorm.includes(normQuery)) return true;
          const tokens = normQuery.split(/\s+/).filter((t) => t.length >= 3);
          return tokens.length > 0 && tokens.every((t) => evNorm.includes(t));
        })
      : mapped;

    if (!filtered.length) {
      return {
        status: "ok",
        events: [],
        reply: normQuery
          ? `Não encontrei nenhum compromisso sobre ${query} nos próximos ${daysAhead} dias.`
          : `Você não tem compromissos marcados para os próximos ${daysAhead} dias.`,
      };
    }

    if (normQuery) {
      const first = filtered[0];
      const dayText =
        first.daysRemaining === 0
          ? "é hoje"
          : first.daysRemaining === 1
            ? "é amanhã (falta 1 dia)"
            : `faltam ${first.daysRemaining} dias`;
      return {
        status: "ok",
        events: filtered,
        reply: `Para ${first.summary}, ${dayText}.`,
      };
    }

    const preview = filtered.slice(0, 4).map((ev) => `${ev.summary} (${ev.whenLabel})`);
    return {
      status: "ok",
      events: filtered,
      reply: `Seus próximos compromissos: ${preview.join("; ")}.`,
    };
  } catch {
    return { status: "offline", reply: "Sem internet para consultar sua agenda agora.", events: [] };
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

export async function listOpenTasks({
  maxResults = 5,
  accessToken = process.env.GOOGLE_CALENDAR_OAUTH_TOKEN,
  egressLogger,
  fetchFn = fetch,
} = {}) {
  if (!accessToken) {
    return { status: "error", reply: "Google Tarefas não conectada via OAuth.", tasks: [] };
  }
  const url = `https://tasks.googleapis.com/tasks/v1/lists/@default/tasks?showCompleted=false&maxResults=${Math.min(10, Math.max(1, maxResults))}`;
  egressLogger?.log({
    destination: "https://tasks.googleapis.com/tasks/v1/lists/@default/tasks",
    category: "google_tasks_read",
    summary: "Consulta de tarefas pendentes",
    authorizedByVoice: true,
  });

  try {
    const res = await fetchFn(url, {
      headers: { Authorization: `Bearer ${accessToken}` },
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) return { status: "error", reply: `Google Tarefas retornou HTTP ${res.status}.`, tasks: [] };
    const data = await res.json();
    const items = Array.isArray(data?.items)
      ? data.items.map((t) => String(t?.title || "").trim()).filter(Boolean)
      : [];
    return {
      status: "ok",
      tasks: items,
      reply: items.length ? `Tarefas pendentes: ${items.join("; ")}.` : "Nenhuma tarefa pendente no Google Tarefas.",
    };
  } catch {
    return { status: "offline", reply: "Sem internet para consultar suas tarefas agora.", tasks: [] };
  }
}

const WEEKDAY_MAP = {
  domingo: 0,
  segunda: 1,
  terca: 2,
  quarta: 3,
  quinta: 4,
  sexta: 5,
  sabado: 6,
};

function _pad2(n) {
  return String(n).padStart(2, "0");
}

function _formatDateYmd(dt) {
  return `${dt.getFullYear()}-${_pad2(dt.getMonth() + 1)}-${_pad2(dt.getDate())}`;
}

export function resolvePortugueseEventWindow(text, now = new Date()) {
  const norm = String(text || "")
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "");

  const target = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  let matchedDayLabel = "";

  if (/\bdepois de amanha\b/.test(norm)) {
    target.setDate(target.getDate() + 2);
    matchedDayLabel = "depois de amanhã";
  } else if (/\bamanha\b/.test(norm)) {
    target.setDate(target.getDate() + 1);
    matchedDayLabel = "amanhã";
  } else if (/\bhoje\b/.test(norm)) {
    matchedDayLabel = "hoje";
  } else {
    const dmMatch = norm.match(/\bdia\s+(\d{1,2})(?:\/(\d{1,2}))?\b|\b(\d{1,2})\/(\d{1,2})\b/);
    if (dmMatch) {
      const day = Number(dmMatch[1] || dmMatch[3]);
      const month = Number(dmMatch[2] || dmMatch[4] || target.getMonth() + 1);
      if (day >= 1 && day <= 31 && month >= 1 && month <= 12) {
        target.setMonth(month - 1, day);
        if (target < new Date(now.getFullYear(), now.getMonth(), now.getDate()) && !dmMatch[2] && !dmMatch[4]) {
          target.setMonth(target.getMonth() + 1);
        }
        matchedDayLabel = `${_pad2(day)}/${_pad2(month)}`;
      }
    } else {
      for (const [name, wd] of Object.entries(WEEKDAY_MAP)) {
        if (new RegExp(`\\b${name}(?:-feira)?\\b`).test(norm)) {
          let delta = (wd - target.getDay() + 7) % 7;
          if (delta === 0) delta = 7;
          target.setDate(target.getDate() + delta);
          matchedDayLabel = name === "sabado" ? "sábado" : name === "terca" ? "terça" : name;
          break;
        }
      }
    }
  }

  let hour = null;
  let minute = 0;
  const timeMatch = norm.match(/\b(?:as\s+)?(\d{1,2})\s*(?:h|:|horas?)\s*(\d{1,2})?\b/);
  if (timeMatch) {
    const h = Number(timeMatch[1]);
    const m = Number(timeMatch[2] || 0);
    if (h >= 0 && h <= 23 && m >= 0 && m <= 59) {
      hour = h;
      minute = m;
    }
  } else if (/\bmeio\s*dia\b/.test(norm)) {
    hour = 12;
  }

  const startYmd = _formatDateYmd(target);
  if (hour === null) {
    const endDt = new Date(target);
    endDt.setDate(endDt.getDate() + 1);
    return {
      isAllDay: true,
      start: { date: startYmd },
      end: { date: _formatDateYmd(endDt) },
      whenLabel: matchedDayLabel || startYmd,
    };
  }

  const startDt = new Date(target.getFullYear(), target.getMonth(), target.getDate(), hour, minute, 0);
  const endDt = new Date(startDt.getTime() + 60 * 60 * 1000);
  const tzOffsetMin = -startDt.getTimezoneOffset();
  const sign = tzOffsetMin >= 0 ? "+" : "-";
  const absMin = Math.abs(tzOffsetMin);
  const tzStr = `${sign}${_pad2(Math.floor(absMin / 60))}:${_pad2(absMin % 60)}`;
  const toOffsetIso = (d) =>
    `${_formatDateYmd(d)}T${_pad2(d.getHours())}:${_pad2(d.getMinutes())}:00${tzStr}`;

  const timeLabel = `${_pad2(hour)}:${_pad2(minute)}`;
  return {
    isAllDay: false,
    start: { dateTime: toOffsetIso(startDt) },
    end: { dateTime: toOffsetIso(endDt) },
    whenLabel: `${matchedDayLabel || startYmd} às ${timeLabel}`,
  };
}

export async function createCalendarEvent({
  summary,
  dateText = "",
  timeText = "",
  accessToken = process.env.GOOGLE_CALENDAR_OAUTH_TOKEN,
  emailAccessToken = process.env.EMAIL_OAUTH_TOKEN,
  sendEmailNotification = true,
  egressLogger,
  fetchFn = fetch,
  now = new Date(),
} = {}) {
  if (!accessToken) {
    return { status: "error", reply: "Google Agenda não conectada via OAuth." };
  }
  const cleanSummary = String(summary || "").trim().slice(0, 200) || "Compromisso";
  const win = resolvePortugueseEventWindow(`${dateText} ${timeText}`.trim(), now);

  const url = "https://www.googleapis.com/calendar/v3/calendars/primary/events?sendUpdates=all";
  const body = JSON.stringify({
    summary: cleanSummary,
    start: win.start,
    end: win.end,
    reminders: {
      useDefault: false,
      overrides: [
        { method: "email", minutes: 60 },
        { method: "popup", minutes: 15 },
      ],
    },
  });
  egressLogger.log({
    destination: url,
    category: "google_calendar_write",
    byteCount: Buffer.byteLength(body, "utf8"),
    summary: `Criação de evento na agenda (${cleanSummary})`,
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
    if (!res.ok) return { status: "error", reply: `Google Agenda retornou HTTP ${res.status}.` };
    const created = await res.json().catch(() => ({}));
    const startIso = created?.start?.dateTime || (created?.start?.date ? `${created.start.date}T00:00:00` : win.start.dateTime || `${win.start.date}T00:00:00`);
    const endIso = created?.end?.dateTime || (created?.end?.date ? `${created.end.date}T00:00:00` : win.end.dateTime || `${win.end.date}T00:00:00`);

    let emailNotified = false;
    const ownerEmail = created?.organizer?.email || created?.creator?.email || "";
    if (sendEmailNotification && emailAccessToken && ownerEmail && ownerEmail.includes("@")) {
      try {
        const mailRes = await sendEmailOAuth({
          to: ownerEmail,
          subject: `Compromisso marcado: ${cleanSummary}`,
          bodyText: `Olá! Você marcou um compromisso na sua agenda:\n\nCompromisso: ${cleanSummary}\nQuando: ${win.whenLabel}\n\nVocê receberá um lembrete automático por e-mail antes do horário.`,
          accessToken: emailAccessToken,
          egressLogger,
          fetchFn,
        });
        emailNotified = mailRes?.status === "ok";
      } catch {
        // Non-fatal if gmail.send scope is not granted
      }
    }

    const notifySuffix = emailNotified ? " Também enviei a confirmação para o seu e-mail." : "";
    return {
      status: "ok",
      emailNotified,
      event: {
        googleEventId: String(created?.id || ""),
        summary: cleanSummary,
        startIso,
        endIso,
        whenLabel: win.whenLabel,
      },
      reply: `Compromisso "${cleanSummary}" marcado na sua Google Agenda para ${win.whenLabel}.${notifySuffix}`,
    };
  } catch {
    return { status: "offline", reply: "Sem internet para marcar o compromisso na agenda." };
  }
}
