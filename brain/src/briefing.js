import { fetchUnreadSummary } from "./integrations/email_oauth.js";
import { listOpenTasks, listTodayEvents, listUpcomingEvents } from "./integrations/google_calendar.js";
import { predictUpcomingRoutines } from "./routine_predictor.js";

const CALENDAR_TTL_MS = 5 * 60 * 1000;
const EMAIL_TTL_MS = 3 * 60 * 1000;
const LOCATION_TTL_MS = 6 * 60 * 60 * 1000;

const _cache = {
  calendar: { at: 0, text: "" },
  email: { at: 0, text: "" },
  location: { at: 0, city: "", state: "" },
};

export function resetBriefingCache() {
  _cache.calendar = { at: 0, text: "" };
  _cache.email = { at: 0, text: "" };
  _cache.location = { at: 0, city: "", state: "" };
}

export function getPeriodGreeting(hour) {
  if (hour >= 5 && hour < 12) return "Bom dia";
  if (hour >= 12 && hour < 18) return "Boa tarde";
  return "Boa noite";
}

/**
 * Resolve a cidade atual da usuária sem assumir "São Paulo" por padrão.
 * Prioriza config explicitamente definida, cache IP geo e fallback no Piauí.
 */
export async function resolveUserCity({
  config = {},
  egressLogger,
  fetchFn = fetch,
  allowNetwork = true,
  nowMs = Date.now(),
} = {}) {
  const profile = config?.profile || {};
  const fallbackCity = String(profile.fallback_city || "Teresina").trim();
  const fallbackState = String(profile.state || "Piauí").trim();
  const configured = String(profile.city || "").trim();

  if (configured && configured.toLowerCase() !== "auto") {
    return { city: configured, state: fallbackState };
  }

  if (_cache.location.city && nowMs - _cache.location.at < LOCATION_TTL_MS) {
    return { city: _cache.location.city, state: _cache.location.state || fallbackState };
  }

  if (allowNetwork && !config?.privacy?.offline_only) {
    try {
      const url = "https://ipwho.is/";
      egressLogger?.log({
        destination: url,
        category: "location_ip_geo",
        summary: "Detecção aproximada de cidade para clima local",
        authorizedByVoice: false,
      });
      const res = await fetchFn(url, { signal: AbortSignal.timeout(1000) });
      if (res?.ok) {
        const data = await res.json();
        const detectedCity = typeof data?.city === "string" ? data.city.trim() : "";
        if (data?.success !== false && detectedCity.length >= 2) {
          const detectedState = typeof data?.region === "string" && data.region.trim()
            ? data.region.trim()
            : fallbackState;
          _cache.location = { at: nowMs, city: detectedCity, state: detectedState };
          return { city: detectedCity, state: detectedState };
        }
      }
    } catch {
      // Fallback silencioso para cidade padrão configurada
    }
  }

  return { city: fallbackCity, state: fallbackState };
}

async function getCalendarAgendaLine({ db, isIntegrationEnabled, egressLogger, fetchFn, nowMs = Date.now() }) {
  if (!isIntegrationEnabled?.("calendar") || !process.env.GOOGLE_CALENDAR_OAUTH_TOKEN) return "";
  if (_cache.calendar.text && nowMs - _cache.calendar.at < CALENDAR_TTL_MS) {
    return _cache.calendar.text;
  }

  const localEvents = typeof db?.listScheduledEvents === "function" ? db.listScheduledEvents("", 5) : [];
  const [todayRes, upcomingRes, tasksRes] = await Promise.all([
    listTodayEvents({ egressLogger, fetchFn }),
    listUpcomingEvents({ daysAhead: 7, maxResults: 3, localEvents, egressLogger, fetchFn }),
    listOpenTasks({ maxResults: 5, egressLogger, fetchFn }),
  ]);

  const parts = [];
  if (todayRes?.status === "ok" && todayRes.reply) {
    parts.push(todayRes.reply.replace(/\.$/, ""));
  } else if (upcomingRes?.status === "ok" && Array.isArray(upcomingRes.events) && upcomingRes.events.length > 0) {
    const first = upcomingRes.events[0];
    parts.push(`próximo compromisso: ${first.summary} (${first.whenLabel})`);
  }
  if (tasksRes?.status === "ok" && Array.isArray(tasksRes.tasks) && tasksRes.tasks.length > 0) {
    parts.push(`tarefas pendentes no Google: ${tasksRes.tasks.slice(0, 4).join(", ")}`);
  }

  const text = parts.join(". ");
  if (text) {
    _cache.calendar = { at: nowMs, text };
  }
  return text;
}

async function getEmailSummaryData({ config, db, isIntegrationEnabled, egressLogger, fetchFn, nowMs = Date.now() }) {
  if (!isIntegrationEnabled?.("email") || !process.env.EMAIL_OAUTH_TOKEN) return null;
  if (_cache.email.text && nowMs - _cache.email.at < EMAIL_TTL_MS) {
    return { text: _cache.email.text, items: _cache.email.items || [] };
  }
  const preferences = typeof db?.getEmailPreferences === "function" ? db.getEmailPreferences() : {};
  const res = await fetchUnreadSummary({
    provider: config?.integrations?.email?.provider || "gmail",
    maxSubjects: 5,
    filterPromotions: true,
    preferences,
    egressLogger,
    fetchFn,
  });
  if (res.status === "ok") {
    const items = Array.isArray(res.items) && res.items.length
      ? res.items
      : (res.subjects || []).slice(0, 5).map((subj, idx) => ({
          sender: res.senders?.[idx] || "",
          subject: subj,
          snippet: res.previews?.[idx] || "",
        }));

    const formatted = items.map((it) => {
      const s = it.subject.length > 65 ? `${it.subject.slice(0, 62)}...` : it.subject;
      return it.sender ? `${it.sender} sobre ${s}` : s;
    });
    const text =
      items.length > 0
        ? `nos seus e-mails principais, encontrei ${items.length} destaque(s): ${formatted.join("; ")}`
        : "sua caixa principal de e-mails está em dia";
    _cache.email = { at: nowMs, text, items };
    return { text, items };
  }
  return null;
}

async function polishBriefingWithGemini({
  ownerName,
  period,
  calendarText,
  localNotes,
  nextTimerSec,
  emailItems,
  fetchFn = fetch,
  egressLogger,
  apiKey = process.env.GEMINI_API_KEY,
}) {
  if (!apiKey) return "";
  const lines = [
    `Você é o Ônix, assistente pessoal estilo Jarvis falando por voz com sua desenvolvedora ${ownerName} (senhora).`,
    `Gere um resumo falado natural, empático e bem organizado (máximo 4 a 5 frases fluidas em PT-BR) para "${period}, o que temos para hoje?".`,
    "REGRAS IMPORTANTES DE FALA:",
    "- Nunca leia emojis, símbolos, códigos de cupom ou assuntos longos palavra por palavra.",
    "- Resuma tarefas/agenda de forma clara e objetiva.",
    "- Para os e-mails abaixo (máximo 5 já filtrados), agrupe ou resuma pelo remetente e pela utilidade prática (ex.: vagas encontradas, confirmações, hotel, prazos) ignorando qualquer anúncio/spam que sobrar, e quando fizer sentido pergunte se ela quer colocar algo na agenda ou abrir no Gmail.",
    "- Não invente informações fora dos dados reais abaixo.",
    `Período: ${period}`,
    calendarText ? `Agenda e Tarefas Google: ${calendarText}` : "Agenda Google: sem compromissos marcados para hoje.",
    localNotes.length ? `Anotações locais: ${localNotes.join("; ")}` : "",
    typeof nextTimerSec === "number" && nextTimerSec > 0 ? `Timer ativo: faltam ${nextTimerSec} segundos.` : "",
    emailItems.length
      ? `Principais e-mails (até 5):\n${emailItems
          .map((it, i) => `${i + 1}. Remetente: ${it.sender || "Desconhecido"} | Assunto: ${it.subject}${it.snippet ? ` | Trecho: ${it.snippet.slice(0, 90)}` : ""}`)
          .join("\n")}`
      : "E-mails principais: nenhum destaque não lido agora.",
    "Responda somente com o texto final que será falado em voz alta, sem aspas nem markdown.",
  ]
    .filter(Boolean)
    .join("\n");

  try {
    const url = "https://generativelanguage.googleapis.com/v1beta/models/gemini-flash-lite-latest:generateContent";
    egressLogger?.log({
      destination: url,
      category: "gemini_api",
      summary: "Resumo inteligente do dia e e-mails importantes (Ônix)",
      authorizedByVoice: false,
    });
    const res = await fetchFn(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-goog-api-key": apiKey,
      },
      body: JSON.stringify({
        contents: [{ role: "user", parts: [{ text: lines }] }],
        generationConfig: { temperature: 0.45, maxOutputTokens: 280 },
      }),
      signal: AbortSignal.timeout(2600),
    });
    if (!res.ok) return "";
    const data = await res.json();
    const out = String(data?.candidates?.[0]?.content?.parts?.[0]?.text || "").trim();
    if (!out || out.length > 750) return "";
    return out.replace(/^["']|["']$/g, "").trim();
  } catch {
    return "";
  }
}

/**
 * Saudação instantânea ao acordar o Ônix ou cumprimentar ("oi ônix", "bom dia").
 * Intencionalmente curta, humana e sem despejar RAM nem clima não solicitado.
 */
export async function buildDynamicGreeting({
  config = {},
  isFirstWake = true,
  recentGreetings = [],
  now = new Date(),
} = {}) {
  const profile = config?.profile || {};
  const ownerName = profile.owner_name || "Loreny";
  const period = getPeriodGreeting(now.getHours());
  const pickIndex = recentGreetings.length;

  const firstWakeVariants = [
    `${period}, ${ownerName}! Como você está hoje?`,
    `Oi, minha desenvolvedora! ${period}! Pode falar.`,
    `${period}, senhora! Estou te ouvindo, o que precisa?`,
    `Oi, ${ownerName}! Tudo bem por aí? Pode mandar.`,
  ];

  const followupVariants = [
    `Oi, senhora! Pode falar.`,
    `Estou aqui, ${ownerName}. O que vamos fazer agora?`,
    `Pois não, minha desenvolvedora?`,
    `${period}, ${ownerName}! Estou ouvindo.`,
  ];

  const pool = isFirstWake ? firstWakeVariants : followupVariants;
  for (let offset = 0; offset < pool.length; offset += 1) {
    const candidate = pool[(pickIndex + offset) % pool.length];
    if (!recentGreetings.includes(candidate)) return candidate;
  }
  return pool[pickIndex % pool.length];
}

/**
 * Resumo completo do dia sob demanda ("o que temos para hoje?", "resumo do meu dia").
 * Foca em tarefas, compromissos, notas locais, timers e e-mails recebidos.
 */
export async function buildDailyBriefing({
  config = {},
  db,
  getNextTimerRemainingSec,
  isIntegrationEnabled = () => false,
  egressLogger,
  fetchFn = fetch,
  now = new Date(),
  includeOnline = true,
} = {}) {
  const profile = config?.profile || {};
  const ownerName = profile.owner_name || "Loreny";
  const period = getPeriodGreeting(now.getHours());
  const canOnline = includeOnline && !config?.privacy?.offline_only;

  const [calendarText, emailData] = await Promise.all([
    canOnline
      ? getCalendarAgendaLine({ db, isIntegrationEnabled, egressLogger, fetchFn, nowMs: now.getTime() })
      : Promise.resolve(""),
    canOnline
      ? getEmailSummaryData({ config, db, isIntegrationEnabled, egressLogger, fetchFn, nowMs: now.getTime() })
      : Promise.resolve(null),
  ]);

  const localNoteRows = typeof db?.listNotes === "function" ? db.listNotes("", 4) : [];
  const localNotes = Array.isArray(localNoteRows) ? localNoteRows.slice(0, 3).map((n) => n.content) : [];
  const nextTimerSec = typeof getNextTimerRemainingSec === "function" ? getNextTimerRemainingSec() : null;
  const emailItems = Array.isArray(emailData?.items) ? emailData.items : [];
  const emailText = emailData?.text || "";

  if (canOnline && isIntegrationEnabled?.("gemini") && process.env.GEMINI_API_KEY && (calendarText || localNotes.length || emailItems.length)) {
    const smart = await polishBriefingWithGemini({
      ownerName,
      period,
      calendarText,
      localNotes,
      nextTimerSec,
      emailItems,
      fetchFn,
      egressLogger,
    });
    if (smart) return smart;
  }

  const sections = [];

  if (calendarText) {
    sections.push(`${calendarText}.`);
  } else if (isIntegrationEnabled?.("calendar") && !process.env.GOOGLE_CALENDAR_OAUTH_TOKEN) {
    sections.push("Agenda e Tarefas do Google ainda não estão conectadas via OAuth.");
  }

  if (localNotes.length > 0) {
    sections.push(`Suas anotações salvas aqui: ${localNotes.join("; ")}.`);
  }

  const predictedRoutines = predictUpcomingRoutines(db, now, { maxResults: 2 });
  if (predictedRoutines.length > 0) {
    sections.push(`Rotina prevista para este horário: ${predictedRoutines.map((r) => r.label).join(" e ")}.`);
  }

  if (typeof nextTimerSec === "number" && nextTimerSec > 0) {
    sections.push(`Há um timer ativo com cerca de ${nextTimerSec} segundos restantes.`);
  }

  if (emailText) {
    sections.push(`${emailText}.`);
  } else if (isIntegrationEnabled?.("email") && !process.env.EMAIL_OAUTH_TOKEN) {
    sections.push("Seu Gmail ainda precisa do token OAuth para eu ler os e-mails recebidos.");
  }

  if (sections.length === 0) {
    return `${period}, ${ownerName}! Não encontrei tarefas locais pendentes no momento. Se quiser que eu leia seus compromissos e e-mails do Gmail automaticamente, basta conectar os tokens OAuth da sua conta Google.`;
  }

  return `${period}, ${ownerName}! Para hoje temos o seguinte: ${sections.join(" ")}`;
}
