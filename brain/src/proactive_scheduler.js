import { buildDailyBriefing } from "./briefing.js";
import { listUpcomingEvents } from "./integrations/google_calendar.js";

const CALENDAR_POLL_CACHE_MS = 5 * 60 * 1000;

export function parseHHMM(value) {
  const match = String(value || "").trim().match(/^(\d{1,2}):(\d{2})$/);
  if (!match) return null;
  const h = Number(match[1]);
  const m = Number(match[2]);
  if (!Number.isInteger(h) || !Number.isInteger(m) || h < 0 || h > 23 || m < 0 || m > 59) {
    return null;
  }
  return h * 60 + m;
}

export function formatHHMM(minutes) {
  const clamped = ((Math.round(minutes) % 1440) + 1440) % 1440;
  const h = Math.floor(clamped / 60);
  const m = clamped % 60;
  return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}`;
}

export function isInQuietHours(now, startStr, endStr) {
  const start = parseHHMM(startStr);
  const end = parseHHMM(endStr);
  if (start === null || end === null || start === end) return false;

  const dt = now instanceof Date ? now : new Date(now);
  const current = dt.getHours() * 60 + dt.getMinutes();

  if (start < end) {
    return current >= start && current < end;
  }
  // Overnight window (e.g. 22:00 -> 07:30)
  return current >= start || current < end;
}

function toLocalDateKey(now) {
  const dt = now instanceof Date ? now : new Date(now);
  return `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, "0")}-${String(dt.getDate()).padStart(2, "0")}`;
}

/**
 * Controls proactive reminders (upcoming appointments) and automatic daily summaries
 * while strictly enforcing quiet hours, per-hour/per-day interruption caps, cooldowns,
 * and a master enable/disable switch.
 */
export class ProactiveScheduler {
  constructor({
    config = {},
    db = null,
    isIntegrationEnabled = () => false,
    egressLogger = null,
    fetchFn = fetch,
    getNextTimerRemainingSec = null,
  } = {}) {
    this.config = config;
    this.db = db;
    this.isIntegrationEnabled = isIntegrationEnabled;
    this.egressLogger = egressLogger;
    this.fetchFn = fetchFn;
    this.getNextTimerRemainingSec = getNextTimerRemainingSec;

    const cfg = config?.proactivity || {};
    this.enabled = cfg.enabled !== false;
    this.quietHoursStart = String(cfg.quiet_hours_start ?? "22:00");
    this.quietHoursEnd = String(cfg.quiet_hours_end ?? "07:30");
    this.maxPerHour = Math.max(0, Number(cfg.max_interruptions_per_hour ?? 2));
    this.maxPerDay = Math.max(0, Number(cfg.max_interruptions_per_day ?? 6));
    this.minCooldownMinutes = Math.max(0, Number(cfg.min_cooldown_minutes ?? 15));
    this.eventLeadMinutes = Math.max(1, Number(cfg.event_reminder_lead_minutes ?? 15));
    this.dailySummaryEnabled = cfg.daily_summary_enabled !== false;
    this.dailySummaryTime = String(cfg.daily_summary_time ?? "08:30");
    this.dailySummaryWindowMinutes = Math.max(15, Number(cfg.daily_summary_window_minutes ?? 120));
    this.askWhenMissingInfo = cfg.ask_when_missing_info !== false;

    this.interruptionTimestamps = [];
    this.notifiedEvents = new Set();
    this.lastDailySummaryDate = null;
    this._onlineEventsCache = { at: 0, events: [] };
  }

  setEnabled(flag) {
    this.enabled = Boolean(flag);
    this.db?.logAudit?.("proactivity_toggled", { enabled: this.enabled });
    return this.enabled;
  }

  setQuietHours(startStr, endStr) {
    if (startStr === "" && endStr === "") {
      this.quietHoursStart = "";
      this.quietHoursEnd = "";
      return true;
    }
    if (parseHHMM(startStr) === null || parseHHMM(endStr) === null) {
      return false;
    }
    this.quietHoursStart = startStr;
    this.quietHoursEnd = endStr;
    this.db?.logAudit?.("proactivity_quiet_hours_updated", {
      start: this.quietHoursStart,
      end: this.quietHoursEnd,
    });
    return true;
  }

  setDailySummary({ enabled, time } = {}) {
    if (typeof enabled === "boolean") {
      this.dailySummaryEnabled = enabled;
    }
    if (typeof time === "string" && time.trim()) {
      if (parseHHMM(time) === null) return false;
      this.dailySummaryTime = time.trim();
    }
    this.db?.logAudit?.("proactivity_daily_summary_updated", {
      enabled: this.dailySummaryEnabled,
      time: this.dailySummaryTime,
    });
    return true;
  }

  setLimits({ maxPerHour, maxPerDay, minCooldownMinutes } = {}) {
    if (Number.isFinite(maxPerHour) && maxPerHour >= 0) {
      this.maxPerHour = Math.floor(maxPerHour);
    }
    if (Number.isFinite(maxPerDay) && maxPerDay >= 0) {
      this.maxPerDay = Math.floor(maxPerDay);
    }
    if (Number.isFinite(minCooldownMinutes) && minCooldownMinutes >= 0) {
      this.minCooldownMinutes = minCooldownMinutes;
    }
    return this.getStatus();
  }

  _pruneTimestamps(nowMs) {
    const cutoff = nowMs - 24 * 60 * 60 * 1000;
    this.interruptionTimestamps = this.interruptionTimestamps.filter((ts) => ts >= cutoff);
  }

  canInterrupt(now = new Date()) {
    const dt = now instanceof Date ? now : new Date(now);
    const nowMs = dt.getTime();
    this._pruneTimestamps(nowMs);

    if (!this.enabled) {
      return { allowed: false, reason: "disabled" };
    }
    if (isInQuietHours(dt, this.quietHoursStart, this.quietHoursEnd)) {
      return { allowed: false, reason: "quiet_hours" };
    }
    if (this.maxPerHour === 0 || this.maxPerDay === 0) {
      return { allowed: false, reason: "limit_zero" };
    }

    const lastTs = this.interruptionTimestamps[this.interruptionTimestamps.length - 1];
    if (lastTs !== undefined && this.minCooldownMinutes > 0) {
      const elapsedMs = nowMs - lastTs;
      if (elapsedMs < this.minCooldownMinutes * 60 * 1000) {
        return { allowed: false, reason: "cooldown" };
      }
    }

    const oneHourAgo = nowMs - 60 * 60 * 1000;
    const hourCount = this.interruptionTimestamps.filter((ts) => ts >= oneHourAgo).length;
    if (hourCount >= this.maxPerHour) {
      return { allowed: false, reason: "hourly_limit" };
    }

    const todayKey = toLocalDateKey(dt);
    const dayCount = this.interruptionTimestamps.filter((ts) => toLocalDateKey(ts) === todayKey).length;
    if (dayCount >= this.maxPerDay) {
      return { allowed: false, reason: "daily_limit" };
    }

    return { allowed: true, reason: "ok", hourCount, dayCount };
  }

  recordInterruption(now = new Date(), kind = "generic", details = {}) {
    const dt = now instanceof Date ? now : new Date(now);
    const nowMs = dt.getTime();
    this._pruneTimestamps(nowMs);
    this.interruptionTimestamps.push(nowMs);
    this.db?.logAudit?.("proactive_interruption", { kind, ...details });
  }

  getStatus(now = new Date()) {
    const dt = now instanceof Date ? now : new Date(now);
    const check = this.canInterrupt(dt);
    const nowMs = dt.getTime();
    const oneHourAgo = nowMs - 60 * 60 * 1000;
    const todayKey = toLocalDateKey(dt);
    const hourCount = this.interruptionTimestamps.filter((ts) => ts >= oneHourAgo).length;
    const dayCount = this.interruptionTimestamps.filter((ts) => toLocalDateKey(ts) === todayKey).length;
    return {
      enabled: this.enabled,
      inQuietHours: isInQuietHours(dt, this.quietHoursStart, this.quietHoursEnd),
      quietHoursStart: this.quietHoursStart,
      quietHoursEnd: this.quietHoursEnd,
      maxPerHour: this.maxPerHour,
      maxPerDay: this.maxPerDay,
      minCooldownMinutes: this.minCooldownMinutes,
      eventLeadMinutes: this.eventLeadMinutes,
      dailySummaryEnabled: this.dailySummaryEnabled,
      dailySummaryTime: this.dailySummaryTime,
      askWhenMissingInfo: this.askWhenMissingInfo,
      interruptionsThisHour: hourCount,
      interruptionsToday: dayCount,
      canInterruptNow: check.allowed,
      blockReason: check.reason,
    };
  }

  async _collectUpcomingEvents(now, { includeOnline = true } = {}) {
    const localRows =
      typeof this.db?.listScheduledEvents === "function"
        ? this.db.listScheduledEvents("", 30)
        : [];
    const combined = [];
    const seen = new Set();

    const addItem = (summary, startIso, idHint = "") => {
      const cleanSummary = String(summary || "").trim();
      const cleanStart = String(startIso || "").trim();
      if (!cleanSummary || !cleanStart) return;
      const dedupKey = `${cleanSummary.toLowerCase()}::${cleanStart.slice(0, 16)}`;
      if (seen.has(dedupKey)) return;
      seen.add(dedupKey);
      combined.push({
        key: idHint ? `${idHint}::${cleanStart.slice(0, 16)}` : dedupKey,
        summary: cleanSummary,
        startIso: cleanStart,
      });
    };

    for (const row of localRows) {
      addItem(row.summary, row.start_iso || row.startIso, row.google_event_id || `local-${row.id}`);
    }

    const canFetchCalendar =
      includeOnline &&
      !this.config?.privacy?.offline_only &&
      this.isIntegrationEnabled?.("calendar") &&
      Boolean(process.env.GOOGLE_CALENDAR_OAUTH_TOKEN);

    if (canFetchCalendar) {
      const nowMs = now.getTime();
      let onlineEvents = this._onlineEventsCache.events;
      if (nowMs - this._onlineEventsCache.at >= CALENDAR_POLL_CACHE_MS) {
        try {
          const res = await listUpcomingEvents({
            daysAhead: 1,
            maxResults: 10,
            localEvents: [],
            egressLogger: this.egressLogger,
            fetchFn: this.fetchFn,
            now,
          });
          onlineEvents = res?.status === "ok" && Array.isArray(res.events) ? res.events : [];
          this._onlineEventsCache = { at: nowMs, events: onlineEvents };
        } catch {
          onlineEvents = [];
        }
      }
      for (const ev of onlineEvents) {
        addItem(ev.summary, ev.startIso, ev.googleEventId || "");
      }
    }

    return combined;
  }

  _isDailySummaryDue(now) {
    if (!this.dailySummaryEnabled) return false;
    const targetMin = parseHHMM(this.dailySummaryTime);
    if (targetMin === null) return false;
    const todayKey = toLocalDateKey(now);
    if (this.lastDailySummaryDate === todayKey) return false;

    const currentMin = now.getHours() * 60 + now.getMinutes();
    return currentMin >= targetMin && currentMin <= targetMin + this.dailySummaryWindowMinutes;
  }

  async checkAndCollectAlerts(now = new Date(), { includeOnline = true } = {}) {
    const dt = now instanceof Date ? now : new Date(now);
    const gate = this.canInterrupt(dt);
    if (!gate.allowed) {
      return [];
    }

    const alerts = [];
    const nowMs = dt.getTime();
    const leadMs = this.eventLeadMinutes * 60 * 1000;

    // 1. Upcoming appointment reminders (local SQLCipher + optional Google Calendar)
    const events = await this._collectUpcomingEvents(dt, { includeOnline });
    for (const ev of events) {
      if (this.notifiedEvents.has(ev.key)) continue;
      const startMs = Date.parse(ev.startIso);
      if (Number.isNaN(startMs)) continue;
      const diffMs = startMs - nowMs;
      // Notify when event is between 2 minutes past start and leadMs ahead
      if (diffMs <= leadMs && diffMs >= -2 * 60 * 1000) {
        if (!this.canInterrupt(dt).allowed) break;
        const minsLeft = Math.max(0, Math.round(diffMs / 60000));
        const timePhrase =
          minsLeft <= 0
            ? "está começando agora"
            : minsLeft === 1
              ? "começa em 1 minuto"
              : `começa em ${minsLeft} minutos`;
        const owner = this.config?.profile?.owner_name || "Loreny";
        const msg = `${owner}, lembrete de compromisso: ${ev.summary} ${timePhrase}.`;
        this.notifiedEvents.add(ev.key);
        this.recordInterruption(dt, "event_reminder", { summary: ev.summary, minsLeft });
        alerts.push(msg);
      }
    }

    // 2. Scheduled daily summary (1x/day within configured window)
    if (this._isDailySummaryDue(dt) && this.canInterrupt(dt).allowed) {
      const summary = await buildDailyBriefing({
        config: this.config,
        db: this.db,
        getNextTimerRemainingSec: this.getNextTimerRemainingSec,
        isIntegrationEnabled: this.isIntegrationEnabled,
        egressLogger: this.egressLogger,
        fetchFn: this.fetchFn,
        now: dt,
        includeOnline,
      });
      this.lastDailySummaryDate = toLocalDateKey(dt);
      this.recordInterruption(dt, "daily_summary", { date: this.lastDailySummaryDate });
      alerts.push(`Resumo diário automático: ${summary}`);
    }

    return alerts;
  }
}
