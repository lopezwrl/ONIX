import crypto from "node:crypto";
import os from "node:os";
import { buildDynamicGreeting } from "./briefing.js";
import { fixPhoneticStt, matchPluginByPhrase, stripWakePrefix } from "./plugins_loader.js";
import { interpretWithGemini } from "./integrations/gemini.js";
import { interpretWithLocalLLM } from "./integrations/local_llm.js";
import { generateChallengePhrase, normalizeText } from "./security.js";
import { analyzeUserMood, getDailyPersonaProfile } from "./emotion_persona.js";
import { predictUpcomingRoutines } from "./routine_predictor.js";
import { runMultiActionWorkflow } from "./workflow_runner.js";
import { getSessionSuggestion, recordWorkspaceItem } from "../plugins/workspace_memory.js";

export const PENDING_REQUEST_TTL_MS = 5 * 60 * 1000;
const SESSION_TRUSTABLE_MEDIUM_PLUGINS = new Set(["email_read", "calendar"]);

/**
 * Routes transcripts through speaker verification, local plugins, Gemini/local LLM,
 * risk-tiered confirmations, and encrypted audit logging.
 */
export class CommandRouter {
  constructor({
    config,
    rootDir,
    db,
    security,
    pluginRegistry,
    egressLogger,
    fetchFn = fetch,
    dryRun = false,
    verifyRemotePin = null,
    telegramBot = null,
    mobilePwaInfo = null,
    systemProfile = null,
    pendingRequestTtlMs = PENDING_REQUEST_TTL_MS,
  }) {
    this.config = config;
    this.rootDir = rootDir;
    this.db = db;
    this.security = security;
    this.pluginRegistry = pluginRegistry;
    this.egressLogger = egressLogger;
    this.fetchFn = fetchFn;
    this.dryRun = dryRun;
    this.verifyRemotePin = verifyRemotePin;
    this.telegramBot = telegramBot;
    this.mobilePwaInfo = mobilePwaInfo;
    this.systemProfile = systemProfile;
    this.pendingRequestTtlMs = pendingRequestTtlMs;
    this.pendingRequests = new Map();
    this.sessionTrustedPlugins = new Set();
    this.activeTimers = [];
    this.conversationHistory = [];
    this.sessionState = {
      currentMedia: null,
      openApps: [],
      openSites: [],
      lastPlugin: null,
      lastActionAt: null,
    };
    this.notifications = [];
    this.conversationHistory = [];
    this.recentGreetings = [];
    this._lastHealthAlertAt = 0;
    this._lastRoutineAlertAt = 0;
    this._askedRestoreSession = false;
    this._pendingSessionRestore = false;

    this.integrationState = new Map([
      ["email", Boolean(config?.integrations?.email?.enabled)],
      ["tiktok", Boolean(config?.integrations?.tiktok?.enabled)],
      ["gemini", config?.integrations?.gemini?.enabled !== false],
      ["telegram", Boolean(config?.integrations?.telegram?.enabled)],
      ["calendar", Boolean(config?.integrations?.calendar?.enabled)],
    ]);

    for (const [name, enabled] of this.integrationState.entries()) {
      const existing = this.db.getIntegrationState(name);
      if (existing) {
        this.integrationState.set(name, Boolean(existing.enabled));
      } else {
        this.db.setIntegrationState(name, { enabled, connected: false });
      }
    }
  }

  isIntegrationEnabled(name) {
    return Boolean(this.integrationState.get(name));
  }

  setIntegrationEnabled(name, enabled) {
    this.integrationState.set(name, Boolean(enabled));
    const existing = this.db.getIntegrationState(name);
    this.db.setIntegrationState(name, {
      enabled: Boolean(enabled),
      connected: Boolean(existing?.connected),
    });
  }

  async handleMessage(msg) {
    const id = msg?.id;
    const type = msg?.type;

    if (type === "history_list") {
      const entries = this.db.getRecentHistory(Math.min(200, Number(msg.limit || 50)));
      return { id, status: "ok", entries };
    }

    if (type === "mobile_info") {
      return { id, status: "ok", info: this.mobilePwaInfo };
    }

    if (type === "wake_greeting") {
      const reply = await buildDynamicGreeting({
        config: this.config,
        isIntegrationEnabled: (name) => this.isIntegrationEnabled(name),
        egressLogger: this.egressLogger,
        fetchFn: this.fetchFn,
        isFirstWake: msg.isFirstWake !== false,
        recentGreetings: this.recentGreetings,
        includeOnline: !this.dryRun,
      });
      if (reply) {
        this.recentGreetings.push(reply);
        if (this.recentGreetings.length > 5) {
          this.recentGreetings = this.recentGreetings.slice(-5);
        }
      }
      return { id, status: "ok", isGreeting: true, reply };
    }

    if (type === "poll_notifications") {
      if (this.config?.integrations?.proactive_startup_alerts === true) {
        this._checkProactiveHealth();
        if (!this.dryRun && !this._askedRestoreSession) {
          this._askedRestoreSession = true;
          const suggestion = getSessionSuggestion(this.rootDir);
          if (suggestion) {
            this._pendingSessionRestore = true;
            this.notifications.push(
              `Loreny, vi que antes você estava mexendo em ${suggestion}. Quer que eu abra tudo de novo?`
            );
          }
        }
        if (!this.dryRun && Date.now() - this._lastRoutineAlertAt >= 3600000) {
          this._lastRoutineAlertAt = Date.now();
          const predicted = predictUpcomingRoutines(this.db, new Date(), { maxResults: 1 });
          if (predicted.length > 0) {
            this.notifications.push(`Loreny, ${predicted[0].prompt}`);
          }
        }
      }
      const alerts = this.notifications.splice(0, this.notifications.length);
      return { id, status: "ok", notifications: alerts };
    }

    if (type === "toggle_integration") {
      const name = String(msg.name || "");
      if (!this.integrationState.has(name)) {
        return { id, status: "error", reply: `Integração desconhecida: ${name}` };
      }
      const next = !this.isIntegrationEnabled(name);
      this.setIntegrationEnabled(name, next);
      return {
        id,
        status: "ok",
        enabled: next,
        reply: `Integração ${name} ${next ? "ativada" : "desligada"}.`,
      };
    }

    if (type === "confirm") {
      return this._handleConfirm({ id, requestId: msg.requestId, confirmed: Boolean(msg.confirmed) });
    }

    if (type === "pin_verify") {
      return this._handlePinVerify({
        id,
        requestId: msg.requestId,
        confirmed: Boolean(msg.confirmed),
        pinOk: Boolean(msg.pinOk),
        challengeAnswer: String(msg.challengeAnswer || ""),
      });
    }

    if (type === "command") {
      return this._handleCommand(msg);
    }

    return { id, status: "error", reply: `Tipo de mensagem desconhecido: ${type}` };
  }

  async _handleCommand(msg) {
    const id = msg.id;
    const text = String(msg.text || "").trim();
    const confidence = Number(msg.confidence || 0);
    const speakerVerified = Boolean(msg.speakerVerified);
    const speakerScore = Number(msg.speakerScore || 0);

    const lock = this.security.isLockedOut();
    if (lock.locked) {
      return {
        id,
        status: "denied",
        reply: `Bloqueio temporário ativo. Tente novamente em ${lock.remainingSeconds} segundos.`,
      };
    }

    const commandId = this.db.logHeardCommand({
      transcript: text,
      confidence,
      speakerVerified,
      speakerScore,
    });

    if (!speakerVerified) {
      const lockedNow = this.security.recordFailure();
      this.db.logExecutedAction({
        commandId,
        actionName: "voice_gate",
        riskLevel: "low",
        status: "denied",
        resultText: "Voz não reconhecida",
      });
      return {
        id,
        status: "denied",
        reply: lockedNow
          ? "Muitas tentativas de voz não reconhecida. Sistema bloqueado temporariamente."
          : "Voz não reconhecida. Comando ignorado.",
      };
    }

    this.security.recordSuccess();

    // 1. Local allowlisted plugins first (100% offline, with PT-BR phonetic fix)
    const cleanText = fixPhoneticStt(text);
    if (this._pendingSessionRestore) {
      this._pendingSessionRestore = false;
      const normReply = normalizeText(cleanText);
      if (/^(sim|pode abrir|quero|reabra|claro|com certeza)\b/.test(normReply)) {
        const wsPlugin = this.pluginRegistry.plugins.get("workspace_memory");
        if (wsPlugin) {
          return this._dispatchPlugin({
            id,
            commandId,
            plugin: wsPlugin,
            args: { action: "restore" },
            matchedPhrase: "reabrir abas",
            rawTranscript: cleanText,
          });
        }
      }
    }
    const canUseGemini = this.isIntegrationEnabled("gemini") && Boolean(process.env.GEMINI_API_KEY);
    const match = matchPluginByPhrase(cleanText, this.pluginRegistry);
    const normClean = stripWakePrefix(fixPhoneticStt(cleanText));
    const isExactOrShortOffline = Boolean(
      match &&
      (normClean === normalizeText(match.matchedPhrase) ||
        (!canUseGemini && cleanText.length > 0))
    );
    if (isExactOrShortOffline) {
      return this._dispatchPlugin({
        id,
        commandId,
        plugin: match.plugin,
        args: {},
        matchedPhrase: match.matchedPhrase,
        rawTranscript: cleanText,
      });
    }

    // 2. Free-form online Gemini API (if enabled AND key configured)
    if (canUseGemini) {
      const recentEvents = typeof this.db?.listScheduledEvents === "function" ? this.db.listScheduledEvents("", 6) : [];
      const companionMemories = typeof this.db?.listCompanionMemories === "function" ? this.db.listCompanionMemories(4) : [];
      const userMood = analyzeUserMood(cleanText, msg?.voiceProsody || null);
      const dailyPersona = getDailyPersonaProfile();
      if (userMood.mood !== "neutral" && typeof this.db?.addCompanionMemory === "function") {
        this.db.addCompanionMemory(userMood.mood, cleanText);
      }
      const gem = await interpretWithGemini({
        transcript: cleanText,
        config: { ...this.config, integrations: { ...this.config.integrations, gemini: { ...this.config?.integrations?.gemini, enabled: true } } },
        pluginRegistry: this.pluginRegistry,
        egressLogger: this.egressLogger,
        privacyAuthorized: false,
        fetchFn: this.fetchFn,
        systemProfile: this.systemProfile,
        history: this.conversationHistory,
        sessionState: { ...this.sessionState, recentEvents, companionMemories, userMood, dailyPersona },
      });
      if (gem.status === "ok") {
        if (gem.isMulti && Array.isArray(gem.actions) && gem.actions.length > 1) {
          const wf = await runMultiActionWorkflow(gem.actions, {
            executeLowRiskStep: (step) =>
              this._executePlugin({
                id,
                commandId,
                plugin: step.plugin,
                args: step.action.args,
                matchedPhrase: "",
                rawTranscript: cleanText,
              }),
            dispatchRiskyStep: (step) =>
              this._dispatchPlugin({
                id,
                commandId,
                plugin: step.plugin,
                args: step.action.args,
                matchedPhrase: "",
                rawTranscript: cleanText,
              }),
          });
          if (wf.haltedForConfirmation) {
            return wf.riskyResponse;
          }
          return { id, status: "ok", reply: gem.reply || wf.replies.join(" ") };
        }
        const finalArgs = { ...(gem.action.args || {}) };
        if (gem.plugin?.name === "answer") {
          const wantsSlow = /\b(devagar|pausadamente|pausado|bem\s+lento|com\s+calma)\b/i.test(cleanText);
          if ((wantsSlow || userMood.suggestedPacing === "slow") && !finalArgs.pacing) {
            finalArgs.pacing = "slow";
          }
          if (finalArgs.pacing === "slow" && typeof finalArgs.text === "string" && !finalArgs.text.includes("...")) {
            finalArgs.text = finalArgs.text.replace(/(\d+)\s*[,;]\s*(?=\d+)/g, "$1... ");
          }
        }
        return this._dispatchPlugin({
          id,
          commandId,
          plugin: gem.plugin,
          args: finalArgs,
          matchedPhrase: "",
          rawTranscript: cleanText,
          suggestedReply: gem.action.reply,
        });
      }
      if (gem.status === "offline") {
        if (match) {
          return this._dispatchPlugin({
            id,
            commandId,
            plugin: match.plugin,
            args: {},
            matchedPhrase: match.matchedPhrase,
            rawTranscript: cleanText,
          });
        }
        // Optional offline fallback: local tiny LLM if enabled
        const local = await interpretWithLocalLLM({
          transcript: text,
          config: this.config,
          rootDir: this.rootDir,
          pluginRegistry: this.pluginRegistry,
        });
        if (local.status === "ok") {
          return this._dispatchPlugin({
            id,
            commandId,
            plugin: local.plugin,
            args: local.action.args,
            matchedPhrase: "",
            rawTranscript: text,
            suggestedReply: local.action.reply,
          });
        }
        return { id, status: "offline", reply: gem.reply };
      }
      return { id, status: gem.status === "denied" ? "denied" : "error", reply: gem.reply };
    }

    // 3. Offline local tiny LLM if Gemini disabled and local_llm enabled
    const local = await interpretWithLocalLLM({
      transcript: text,
      config: this.config,
      rootDir: this.rootDir,
      pluginRegistry: this.pluginRegistry,
    });
    if (local.status === "ok") {
      return this._dispatchPlugin({
        id,
        commandId,
        plugin: local.plugin,
        args: local.action.args,
        matchedPhrase: "",
        rawTranscript: text,
        suggestedReply: local.action.reply,
      });
    }

    return {
      id,
      status: "error",
      reply: "Não reconheci esse comando localmente.",
    };
  }

  async _dispatchPlugin({ id, commandId, plugin, args, matchedPhrase, rawTranscript, suggestedReply = "" }) {
    const trustedMedium =
      plugin.risk === "medium" &&
      SESSION_TRUSTABLE_MEDIUM_PLUGINS.has(plugin.name) &&
      this.sessionTrustedPlugins.has(plugin.name);
    if (plugin.risk === "low" || trustedMedium) {
      return this._executePlugin({
        id,
        commandId,
        plugin,
        args,
        matchedPhrase,
        rawTranscript,
        suggestedReply,
      });
    }

    this._cleanupExpiredPending();
    const requestId = crypto.randomBytes(12).toString("hex");
    this.pendingRequests.set(requestId, {
      commandId,
      plugin,
      args,
      matchedPhrase,
      rawTranscript,
      suggestedReply,
      stage: "spoken_confirm",
      challengePhrase: null,
      createdAt: Date.now(),
    });

    const customConfirm =
      typeof plugin.confirmationMessage === "function"
        ? plugin.confirmationMessage(args || {}, { rawTranscript, transcript: normalizeText(rawTranscript) })
        : "";

    return {
      id,
      status: "needs_confirmation",
      requestId,
      risk: plugin.risk,
      reply: customConfirm || `Confirma executar ${plugin.description}? Diga sim ou não.`,
    };
  }

  async _handleConfirm({ id, requestId, confirmed }) {
    const pending = this.pendingRequests.get(requestId);
    if (!pending) {
      this._cleanupExpiredPending();
      return { id, status: "error", reply: "Solicitação expirada ou inexistente." };
    }
    if (this._isPendingExpired(pending)) {
      this.pendingRequests.delete(requestId);
      this.db.logAudit?.("pending_request_expired", {
        requestId,
        actionName: pending.plugin?.name || "unknown",
        stage: pending.stage || "spoken_confirm",
      });
      this._cleanupExpiredPending();
      return { id, status: "error", reply: "Solicitação expirada. Peça o comando novamente." };
    }
    this._cleanupExpiredPending(Date.now(), requestId);

    this.db.logConfirmation({
      commandId: pending.commandId,
      actionName: pending.plugin.name,
      confirmationType: "spoken",
      confirmed,
    });

    if (!confirmed) {
      this.pendingRequests.delete(requestId);
      this.db.logExecutedAction({
        commandId: pending.commandId,
        actionName: pending.plugin.name,
        riskLevel: pending.plugin.risk,
        args: pending.args,
        status: "cancelled",
        resultText: "Cancelado pelo usuário",
      });
      return { id, status: "ok", reply: "Ação cancelada." };
    }

    if (pending.plugin.risk === "medium") {
      this.pendingRequests.delete(requestId);
      if (SESSION_TRUSTABLE_MEDIUM_PLUGINS.has(pending.plugin.name)) {
        this.sessionTrustedPlugins.add(pending.plugin.name);
      }
      return this._executePlugin({ id, ...pending });
    }

    // High risk: require PIN (+ optional random anti-replay challenge phrase)
    const useChallenge = Boolean(this.config?.security?.challenge_phrase_for_high_risk);
    pending.stage = "pin";
    pending.challengePhrase = useChallenge ? generateChallengePhrase() : null;

    return {
      id,
      status: "needs_pin",
      requestId,
      actionSummary: pending.plugin.description,
      challengePhrase: pending.challengePhrase,
      reply: "Ação de risco alto. Informe seu PIN na janela de confirmação.",
    };
  }

  async _handlePinVerify({ id, requestId, confirmed, pinOk, challengeAnswer }) {
    const pending = this.pendingRequests.get(requestId);
    if (!pending) {
      this._cleanupExpiredPending();
      return { id, status: "error", reply: "Solicitação de PIN expirada." };
    }
    if (this._isPendingExpired(pending)) {
      this.pendingRequests.delete(requestId);
      this.db.logAudit?.("pending_request_expired", {
        requestId,
        actionName: pending.plugin?.name || "unknown",
        stage: pending.stage || "pin",
      });
      this._cleanupExpiredPending();
      return { id, status: "error", reply: "Solicitação expirada. Peça o comando novamente." };
    }
    this._cleanupExpiredPending(Date.now(), requestId);

    if (!confirmed) {
      this.pendingRequests.delete(requestId);
      this.db.logConfirmation({
        commandId: pending.commandId,
        actionName: pending.plugin.name,
        confirmationType: "pin",
        confirmed: false,
      });
      return { id, status: "ok", reply: "Confirmação de PIN cancelada." };
    }

    const challengeOk =
      !pending.challengePhrase ||
      normalizeText(challengeAnswer) === normalizeText(pending.challengePhrase);

    const passed = pinOk && challengeOk;
    this.db.logConfirmation({
      commandId: pending.commandId,
      actionName: pending.plugin.name,
      confirmationType: pending.challengePhrase ? "pin+challenge" : "pin",
      confirmed: passed,
    });

    this.pendingRequests.delete(requestId);

    if (!passed) {
      const lockedNow = this.security.recordFailure();
      this.db.logExecutedAction({
        commandId: pending.commandId,
        actionName: pending.plugin.name,
        riskLevel: pending.plugin.risk,
        args: pending.args,
        status: "denied",
        resultText: pinOk ? "Frase-desafio incorreta" : "PIN incorreto",
      });
      return {
        id,
        status: "denied",
        reply: lockedNow
          ? "Muitas falhas de PIN. Sistema bloqueado temporariamente."
          : "PIN ou frase-desafio incorreto. Ação bloqueada.",
      };
    }

    this.security.recordSuccess();
    return this._executePlugin({ id, ...pending });
  }

  async _executePlugin({ id, commandId, plugin, args, matchedPhrase, rawTranscript, suggestedReply = "" }) {
    const ctx = {
      config: this.config,
      rootDir: this.rootDir,
      db: this.db,
      security: this.security,
      egressLogger: this.egressLogger,
      fetchFn: this.fetchFn,
      dryRun: this.dryRun,
      telegramBot: this.telegramBot,
      systemProfile: this.systemProfile,
      scheduleTimer: (seconds, label) => this._scheduleTimer(seconds, label),
      cancelTimers: () => this._cancelTimers(),
      getNextTimerRemainingSec: () => this._getNextTimerRemainingSec(),
      transcript: normalizeText(rawTranscript),
      rawTranscript,
      matchedPhrase,
      recentGreetings: this.recentGreetings,
      isIntegrationEnabled: (name) => this.isIntegrationEnabled(name),
      setIntegrationEnabled: (name, enabled) => this.setIntegrationEnabled(name, enabled),
    };

    try {
      const res = await plugin.execute(args || {}, ctx);
      if (!this.dryRun && (res?.url || args?.url)) {
        recordWorkspaceItem(this.rootDir, {
          url: String(res?.url || args?.url || ""),
          label: String(args?.query || args?.title || res?.url || args?.url || ""),
        });
      }
      if ((res?.status || "ok") === "ok") {
        this.sessionState.lastPlugin = plugin.name;
        this.sessionState.lastActionAt = Date.now();
        if (plugin.name === "open_browser") {
          const siteLabel = String(args?.site || res?.url || "").trim();
          if (siteLabel && !this.sessionState.openSites.includes(siteLabel)) {
            this.sessionState.openSites.push(siteLabel);
          }
          if (args?.query || /music\.youtube|youtube/i.test(String(res?.url || args?.site || ""))) {
            this.sessionState.currentMedia = String(args?.query || siteLabel || "YouTube Music");
          }
        } else if (plugin.name === "open_app" && args?.app) {
          const appName = String(args.app).trim();
          if (appName && !this.sessionState.openApps.includes(appName)) {
            this.sessionState.openApps.push(appName);
          }
        }
      }
      const rawReply = String(res?.reply || "").trim();
      const cleanSuggested = String(suggestedReply || "").trim();
      const isPlaceholderIntro = /^(aqui est[aá]|claro[,!.\s]|certo[,!.\s]|com certeza[,!.\s]|vou explicar|posso explicar)/i.test(
        cleanSuggested
      );
      let finalReply;
      if (plugin.name === "answer") {
        if (rawReply && cleanSuggested) {
          finalReply =
            (isPlaceholderIntro && rawReply.length >= 25) ||
            rawReply.length > cleanSuggested.length + 12
              ? rawReply
              : cleanSuggested;
        } else {
          finalReply = cleanSuggested || rawReply;
        }
      } else {
        finalReply = rawReply || cleanSuggested;
      }

      this.db.logExecutedAction({
        commandId,
        actionName: plugin.name,
        riskLevel: plugin.risk,
        args: args || {},
        status: res.status || "ok",
        resultText: finalReply,
      });
      if (rawTranscript && finalReply) {
        this.conversationHistory.push({ role: "user", text: rawTranscript });
        this.conversationHistory.push({ role: "model", text: finalReply });
        if (this.conversationHistory.length > 10) {
          this.conversationHistory = this.conversationHistory.slice(-10);
        }
      }
      return {
        id,
        status: res.status || "ok",
        reply: finalReply,
        ...(res.controlAction ? { controlAction: res.controlAction } : {}),
      };
    } catch (err) {
      this.db.logExecutedAction({
        commandId,
        actionName: plugin.name,
        riskLevel: plugin.risk,
        args: args || {},
        status: "error",
        resultText: String(err?.message || err),
      });
      return { id, status: "error", reply: `Erro ao executar ${plugin.name}: ${err.message}` };
    }
  }

  _isPendingExpired(pending, nowMs = Date.now()) {
    if (!pending || typeof pending.createdAt !== "number") return false;
    return nowMs - pending.createdAt > this.pendingRequestTtlMs;
  }

  _cleanupExpiredPending(nowMs = Date.now(), excludeRequestId = null) {
    let removed = 0;
    for (const [reqId, entry] of this.pendingRequests.entries()) {
      if (excludeRequestId && reqId === excludeRequestId) continue;
      if (this._isPendingExpired(entry, nowMs)) {
        this.pendingRequests.delete(reqId);
        this.db.logAudit?.("pending_request_expired", {
          requestId: reqId,
          actionName: entry.plugin?.name || "unknown",
          stage: entry.stage || "unknown",
        });
        removed += 1;
      }
    }
    return removed;
  }

  _scheduleTimer(seconds, label) {
    const dueAt = Date.now() + seconds * 1000;
    const handle = setTimeout(() => {
      this.notifications.push(`Atenção! Seu timer de ${label} terminou.`);
      this.activeTimers = this.activeTimers.filter((t) => t.handle !== handle);
    }, seconds * 1000);
    if (typeof handle.unref === "function") handle.unref();
    this.activeTimers.push({ dueAt, label, handle });
  }

  _cancelTimers() {
    for (const t of this.activeTimers) clearTimeout(t.handle);
    this.activeTimers = [];
  }

  _getNextTimerRemainingSec() {
    if (!this.activeTimers.length) return null;
    const nextDue = Math.min(...this.activeTimers.map((t) => t.dueAt));
    return Math.max(0, Math.ceil((nextDue - Date.now()) / 1000));
  }

  _checkProactiveHealth(nowMs = Date.now()) {
    if (this.dryRun) return;
    // Check at most once every 15 minutes so it never spams the user
    if (nowMs - this._lastHealthAlertAt < 900000) return;
    const freeMb = Math.round(os.freemem() / 1048576);
    if (freeMb > 0 && freeMb < 350) {
      this._lastHealthAlertAt = nowMs;
      this.notifications.push(
        `Loreny, a memória livre está baixa, com ${freeMb} megabytes. Quer que eu feche alguma aba ou limpe arquivos temporários?`
      );
    }
  }
}
