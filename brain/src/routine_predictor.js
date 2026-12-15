/**
 * Proactive Routine & Habit Predictor (Temporal Pattern Mining):
 * Mines recurring user actions by (actionName, argsKey, hourWindow) from
 * encrypted SQLite command history to anticipate tasks before being asked.
 */

const IGNORED_ROUTINE_ACTIONS = new Set([
  "answer",
  "identity",
  "goodbye",
  "voice_gate",
  "history_query",
  "history_wipe",
  "voice_style",
]);

function formatActionSuggestion(actionName, argsObj = {}) {
  const app = String(argsObj?.app || "").trim();
  const site = String(argsObj?.site || "").trim();
  if (actionName === "briefing") return "ver o resumo do seu dia";
  if (actionName === "calendar") return "conferir sua Google Agenda";
  if (actionName === "email_read") return "checar seus e-mails importantes";
  if (actionName === "open_app" && app) return `abrir o ${app}`;
  if (actionName === "open_browser" && site) return `abrir o ${site}`;
  if (actionName === "pc_health") return "verificar a saúde do computador";
  if (actionName === "weather") return "ver a previsão do tempo";
  if (actionName === "companion_knowledge") return "revisar seus estudos ou curiosidades";
  return `executar ${actionName}`;
}

export function predictUpcomingRoutines(db, now = new Date(), { minDistinctDays = 2, maxResults = 3 } = {}) {
  if (!db || typeof db.getSuccessfulActionHistory !== "function") return [];

  const rows = db.getSuccessfulActionHistory(300);
  if (!Array.isArray(rows) || !rows.length) return [];

  const currentHour = now.getHours();
  const todayStr = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;

  const buckets = new Map();
  const doneToday = new Set();

  for (const row of rows) {
    const actionName = String(row?.action_name || "").trim();
    if (!actionName || IGNORED_ROUTINE_ACTIONS.has(actionName)) continue;

    let argsObj = {};
    try {
      argsObj = JSON.parse(row?.args_json || "{}");
    } catch {}
    const keyTarget = String(argsObj?.app || argsObj?.site || argsObj?.mode || "").toLowerCase().trim();
    const signature = `${actionName}::${keyTarget}`;

    const createdAt = String(row?.created_at || "");
    const datePart = createdAt.slice(0, 10);
    const hourNum = Number(createdAt.slice(11, 13));
    if (!datePart || !Number.isFinite(hourNum)) continue;

    if (datePart === todayStr && Math.abs(hourNum - currentHour) <= 2) {
      doneToday.add(signature);
      continue;
    }

    // Match within ±1 hour window around current time
    const hourDiff = Math.min(
      Math.abs(hourNum - currentHour),
      24 - Math.abs(hourNum - currentHour)
    );
    if (hourDiff > 1) continue;

    if (!buckets.has(signature)) {
      buckets.set(signature, {
        signature,
        actionName,
        argsObj,
        days: new Set(),
        count: 0,
        hours: [],
      });
    }
    const entry = buckets.get(signature);
    entry.days.add(datePart);
    entry.count += 1;
    entry.hours.push(hourNum);
  }

  const predictions = [];
  for (const entry of buckets.values()) {
    if (doneToday.has(entry.signature)) continue;
    if (entry.days.size < minDistinctDays) continue;
    const avgHour = Math.round(entry.hours.reduce((a, b) => a + b, 0) / entry.hours.length);
    const label = formatActionSuggestion(entry.actionName, entry.argsObj);
    predictions.push({
      signature: entry.signature,
      actionName: entry.actionName,
      args: entry.argsObj,
      distinctDays: entry.days.size,
      totalCount: entry.count,
      typicalHour: avgHour,
      label,
      prompt: `Você costuma ${label} por volta das ${String(avgHour).padStart(2, "0")}h. Quer que eu faça isso agora?`,
    });
  }

  predictions.sort((a, b) => b.distinctDays - a.distinctDays || b.totalCount - a.totalCount);
  return predictions.slice(0, maxResults);
}
