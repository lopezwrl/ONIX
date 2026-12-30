import crypto from "node:crypto";
import os from "node:os";
import { buildDynamicGreeting } from "./briefing.js";
import { fixPhoneticStt, matchPluginByPhrase, stripWakePrefix } from "./plugins_loader.js";
import { interpretWithGemini } from "./integrations/gemini.js";
import { interpretWithLocalLLM } from "./integrations/local_llm.js";
import { generateChallengePhrase, normalizeText } from "./security.js";
import { analyzeUserMood, getDailyPersonaProfile } from "./emotion_persona.js";
import { predictUpcomingRoutines } from "./routine_predictor.js";
import { selectRelevantMemories } from "./memory_retriever.js";
import {
  buildGuestBlockedReply,
  detectGuestBlockedDomain,
  filterPluginRegistryForGuest,
  isPluginAllowedForGuest,
} from "./guest_policy.js";
import {
  CLARIFICATION_TTL_MS,
  detectMissingInformation,
  isClarificationCancel,
} from "./clarification.js";
import { ProactiveScheduler } from "./proactive_scheduler.js";
import { AutonomyPolicy } from "./autonomy_policy.js";
import { BackgroundTaskManager } from "./background_tasks.js";
import { closeCandidateProcesses } from "../plugins/process_advisor.js";
import { resolveProfileIdentity } from "./system_profile.js";
import { performUndo } from "./undo_manager.js";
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
    geminiRetryOptions = {},
  }) {
    this.config = resolveProfileIdentity(config || {});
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
    this.geminiRetryOptions = geminiRetryOptions;
    this.pendingRequests = new Map();
    this.resolvedRequests = new Map();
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
    this.backgroundTasks = new BackgroundTaskManager({
      maxConcurrent: 2,
      onComplete: (job) => {
        const msg =
          job.status === "completed"
            ? `Tarefa #${job.id} concluída em segundo plano (${job.label}): ${job.resultReply}`
            : `Tarefa #${job.id} falhou em segundo plano (${job.label}): ${job.error}`;
        this.notifications.push(msg);
      },
    });
    this.conversationHistory = [];
    this.recentGreetings = [];
    this._lastHealthAlertAt = 0;
    this._lastRoutineAlertAt = 0;
    this._askedRestoreSession = false;
    this._pendingSessionRestore = false;
    this._pendingMemoryCapture = false;
    this._pendingForgetAll = false;
    this.callActionFn = null;
    this.processScannerFn = null;
    this.processCloseFn = null;
    this._pendingWhatsAppCall = null;
    this._pendingProcessCleanup = null;
    this._pendingClarification = null;

    this.integrationState = new Map([
      ["email", Boolean(config?.integrations?.email?.enabled)],
      ["tiktok", Boolean(config?.integrations?.tiktok?.enabled)],
      ["gemini", config?.integrations?.gemini?.enabled !== false],
      ["telegram", Boolean(config?.integrations?.telegram?.enabled)],
      ["calendar", Boolean(config?.integrations?.calendar?.enabled)],
      ["proactivity", config?.proactivity?.enabled !== false],
    ]);

    for (const [name, enabled] of this.integrationState.entries()) {
      const existing = this.db.getIntegrationState(name);
      if (existing) {
        this.integrationState.set(name, Boolean(existing.enabled));
      } else {
        this.db.setIntegrationState(name, { enabled, connected: false });
      }
    }

    this.proactiveScheduler = new ProactiveScheduler({
      config: {
        ...config,
        proactivity: {
          ...(config?.proactivity || {}),
          enabled: this.isIntegrationEnabled("proactivity"),
        },
      },
      db: this.db,
      isIntegrationEnabled: (name) => this.isIntegrationEnabled(name),
      egressLogger: this.egressLogger,
      fetchFn: this.fetchFn,
      getNextTimerRemainingSec: () => this._getNextTimerRemainingSec(),
    });

    this.autonomyPolicy = new AutonomyPolicy(config);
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

    if (type === "incoming_call") {
      const caller = String(msg.caller || "contato desconhecido").trim();
      this._pendingWhatsAppCall = {
        app: String(msg.app || "whatsapp"),
        caller,
        detectedAt: Date.now(),
      };
      const alert = `Chamada recebida no WhatsApp de ${caller}. Deseja atender ou recusar?`;
      this.notifications.push(alert);
      this.db.logAudit?.("whatsapp_incoming_call", { caller });
      return { id, status: "ok", reply: alert, pendingCall: this._pendingWhatsAppCall };
    }

    if (type === "history_list") {
      if (msg.actorRole === "guest") {
        return { id, status: "denied", actorRole: "guest", reply: buildGuestBlockedReply("memory") };
      }
      const limit = Math.min(200, Number(msg.limit || 50));
      const entries = this.db.getRecentHistory(limit);
      const actions = typeof this.db.listActionJournal === "function" ? this.db.listActionJournal(limit) : [];
      return { id, status: "ok", entries, actions };
    }

    if (type === "memory_list") {
      if (msg.actorRole === "guest") {
        return { id, status: "denied", actorRole: "guest", reply: buildGuestBlockedReply("memory") };
      }
      const entries =
        typeof this.db?.listPersonalMemories === "function"
          ? this.db.listPersonalMemories({
              category: String(msg.category || ""),
              query: String(msg.query || ""),
              limit: Math.min(200, Number(msg.limit || 50)),
            })
          : [];
      return { id, status: "ok", entries };
    }

    if (type === "pending_list") {
      return { id, status: "ok", pending: this.listPendingApprovals() };
    }

    if (type === "pending_status") {
      return this._handlePendingStatus({ id, requestId: String(msg.requestId || "") });
    }

    if (type === "mobile_approve") {
      return this._handleMobileApprove({
        id,
        requestId: String(msg.requestId || ""),
        approved: Boolean(msg.approved),
        via: String(msg.via || "mobile_pwa"),
        pinOk: msg.pinOk === undefined ? null : Boolean(msg.pinOk),
        challengeAnswer: String(msg.challengeAnswer || ""),
      });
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
      const now = msg.now ? new Date(msg.now) : new Date();
      const shouldRunProactive = !this.dryRun || Boolean(msg.checkProactive);
      if (shouldRunProactive && this.proactiveScheduler) {
        const scheduledAlerts = await this.proactiveScheduler.checkAndCollectAlerts(now, {
          includeOnline: !this.dryRun,
        });
        for (const alert of scheduledAlerts) {
          this.notifications.push(alert);
        }
      }
      if (
        this.config?.integrations?.proactive_startup_alerts === true &&
        (!this.proactiveScheduler || this.proactiveScheduler.canInterrupt(now).allowed)
      ) {
        this._checkProactiveHealth(now.getTime());
        if (!this.dryRun && !this._askedRestoreSession && this.proactiveScheduler?.canInterrupt(now).allowed) {
          this._askedRestoreSession = true;
          const suggestion = getSessionSuggestion(this.rootDir);
          if (suggestion) {
            this._pendingSessionRestore = true;
            this.proactiveScheduler.recordInterruption(now, "session_restore");
            const owner = this.config?.profile?.owner_name || "Usuário";
            this.notifications.push(
              `${owner}, vi que antes você estava mexendo em ${suggestion}. Quer que eu abra tudo de novo?`
            );
          }
        }
        if (
          !this.dryRun &&
          now.getTime() - this._lastRoutineAlertAt >= 3600000 &&
          this.proactiveScheduler?.canInterrupt(now).allowed
        ) {
          this._lastRoutineAlertAt = now.getTime();
          const predicted = predictUpcomingRoutines(this.db, now, { maxResults: 1 });
          if (predicted.length > 0) {
            this.proactiveScheduler.recordInterruption(now, "routine_hint");
            const owner = this.config?.profile?.owner_name || "Usuário";
            this.notifications.push(`${owner}, ${predicted[0].prompt}`);
          }
        }
      }
      const alerts = this.notifications.splice(0, this.notifications.length);
      return { id, status: "ok", notifications: alerts };
    }

    if (type === "proactivity_config") {
      if (msg.actorRole === "guest") {
        return { id, status: "denied", actorRole: "guest", reply: buildGuestBlockedReply("system") };
      }
      if (typeof msg.enabled === "boolean") {
        this.proactiveScheduler.setEnabled(msg.enabled);
        this.setIntegrationEnabled("proactivity", msg.enabled);
      }
      if (msg.quietHoursStart !== undefined && msg.quietHoursEnd !== undefined) {
        this.proactiveScheduler.setQuietHours(String(msg.quietHoursStart), String(msg.quietHoursEnd));
      }
      if (msg.dailySummaryEnabled !== undefined || msg.dailySummaryTime !== undefined) {
        this.proactiveScheduler.setDailySummary({
          enabled: msg.dailySummaryEnabled,
          time: msg.dailySummaryTime,
        });
      }
      if (
        msg.maxPerHour !== undefined ||
        msg.maxPerDay !== undefined ||
        msg.minCooldownMinutes !== undefined
      ) {
        this.proactiveScheduler.setLimits({
          maxPerHour: msg.maxPerHour,
          maxPerDay: msg.maxPerDay,
          minCooldownMinutes: msg.minCooldownMinutes,
        });
      }
      return { id, status: "ok", proactivity: this.proactiveScheduler.getStatus() };
    }

    if (type === "action_journal_list") {
      if (msg.actorRole === "guest") {
        return { id, status: "denied", actorRole: "guest", reply: buildGuestBlockedReply("memory") };
      }
      const entries = this.db.listActionJournal?.(Math.min(100, Number(msg.limit || 20))) || [];
      return { id, status: "ok", entries };
    }

    if (type === "undo_last") {
      if (msg.actorRole === "guest") {
        return { id, status: "denied", actorRole: "guest", reply: buildGuestBlockedReply("system") };
      }
      const res = this.undoLastAction();
      return { id, status: res.ok ? "ok" : "error", undone: res.ok, reply: res.reply };
    }

    if (type === "autonomy_config") {
      if (msg.actorRole === "guest") {
        return { id, status: "denied", actorRole: "guest", reply: buildGuestBlockedReply("system") };
      }
      if (msg.actionName && msg.level) {
        const plugin = this.pluginRegistry.get?.(String(msg.actionName).trim());
        const risk = plugin?.risk || "low";
        const res = this.autonomyPolicy.setLevel(String(msg.actionName), String(msg.level), risk);
        if (!res.ok) {
          return { id, status: "denied", reply: res.reason };
        }
        this.db.logAudit?.("autonomy_updated", res);
      }
      return { id, status: "ok", autonomy: this.autonomyPolicy.snapshot() };
    }

    if (type === "toggle_integration") {
      if (msg.actorRole === "guest") {
        return { id, status: "denied", actorRole: "guest", reply: buildGuestBlockedReply("system") };
      }
      const name = String(msg.name || "");
      if (!this.integrationState.has(name)) {
        return { id, status: "error", reply: `Integração desconhecida: ${name}` };
      }
      const next = !this.isIntegrationEnabled(name);
      this.setIntegrationEnabled(name, next);
      if (name === "proactivity" && this.proactiveScheduler) {
        this.proactiveScheduler.setEnabled(next);
      }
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

    const isGuest =
      !speakerVerified &&
      (msg.actorRole === "guest" || this.config?.voiceprint?.guest_mode_always === true);

    if (!speakerVerified && !isGuest) {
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

    if (isGuest) {
      this.db.logAudit?.("guest_command", {
        commandId,
        speakerScore,
        authMethod: String(msg.authMethod || "none"),
      });
      return this._handleGuestCommand({ id, commandId, text });
    }

    this.security.recordSuccess();

    // 1. Local allowlisted plugins first (100% offline, with PT-BR phonetic fix)
    let cleanText = fixPhoneticStt(text);
    if (this._pendingClarification) {
      const pending = this._pendingClarification;
      this.callActionFn = null;
    this.processScannerFn = null;
    this.processCloseFn = null;
    this._pendingWhatsAppCall = null;
    this._pendingProcessCleanup = null;
    this._pendingClarification = null;
      if (Date.now() - pending.createdAt <= CLARIFICATION_TTL_MS) {
        if (isClarificationCancel(cleanText)) {
          return { id, status: "ok", reply: "Tudo bem, cancelei." };
        }
        cleanText = pending.combine(cleanText);
      }
    }
    if (this._pendingMemoryCapture) {
      this._pendingMemoryCapture = false;
      const normCapture = normalizeText(cleanText);
      if (/^(cancelar|cancela|deixa|nao|esquece)$/.test(normCapture)) {
        return { id, status: "ok", reply: "Tudo bem, não salvei nada." };
      }
      const memPlugin = this.pluginRegistry.plugins?.get?.("personal_memory") || this.pluginRegistry.get?.("personal_memory");
      if (memPlugin) {
        return this._dispatchPlugin({
          id,
          commandId,
          plugin: memPlugin,
          args: { mode: "remember", content: cleanText },
          matchedPhrase: "lembra disso",
          rawTranscript: cleanText,
        });
      }
    }
    if (this._pendingForgetAll) {
      this._pendingForgetAll = false;
      const normReply = normalizeText(cleanText);
      const memPlugin = this.pluginRegistry.plugins?.get?.("personal_memory") || this.pluginRegistry.get?.("personal_memory");
      if (/^(sim|confirmo|confirmar|pode|apaga|apagar|claro|com certeza)\b/.test(normReply) && memPlugin) {
        return this._dispatchPlugin({
          id,
          commandId,
          plugin: memPlugin,
          args: { mode: "forget", all: true, confirmAll: true },
          matchedPhrase: "esquece tudo sobre mim",
          rawTranscript: cleanText,
        });
      }
      return { id, status: "ok", reply: "Tudo bem, mantive suas memórias salvas." };
    }
    if (this._pendingProcessCleanup && Date.now() - this._pendingProcessCleanup.createdAt < 60_000) {
      const normProc = normalizeText(cleanText);
      const confirmed = /^(sim|pode fechar|fecha|fechar|confirmo|confirma|ok|claro)\b/.test(normProc);
      const denied = /^(nao|cancelar|cancela|deixa|manter|negativo)\b/.test(normProc);
      if (confirmed || denied) {
        const pending = this._pendingProcessCleanup;
        this._pendingProcessCleanup = null;
        if (denied) {
          return { id, status: "ok", reply: "Combinado, mantive todos os processos abertos." };
        }
        const closer = this.processCloseFn || closeCandidateProcesses;
        const result = await closer(pending.candidates, { dryRun: this.dryRun });
        const reply = result.closed.length
          ? `Fechei ${result.closed.length} processo(s) desnecessário(s): ${result.closed.join(", ")}.`
          : "Não foi possível fechar os processos selecionados (talvez já tenham sido encerrados ou exijam permissão de administrador).";
        this.db.logActionJournal?.({
          actionName: "process_advisor_close",
          autonomyLevel: "confirma",
          status: "ok",
          summary: reply,
          args: { closed: result.closed },
        });
        return { id, status: "ok", closed: result.closed, skipped: result.skipped, reply };
      }
    }
    if (this._pendingWhatsAppCall && Date.now() - this._pendingWhatsAppCall.detectedAt < 45_000) {
      const normCall = normalizeText(cleanText);
      const wantsAnswer = /^(atender|atende|pode atender|atenda|sim|aceitar|aceita)\b/.test(normCall);
      const wantsDecline = /^(recusar|recusa|rejeitar|rejeita|desligar|desliga|nao|ignorar|ignora)\b/.test(normCall);
      if (wantsAnswer || wantsDecline) {
        const callPlugin = this.pluginRegistry.get?.("whatsapp_call");
        this._pendingWhatsAppCall = null;
        if (callPlugin) {
          return this._executePlugin({
            id,
            commandId,
            plugin: callPlugin,
            args: { action: wantsAnswer ? "answer" : "decline" },
            matchedPhrase: wantsAnswer ? "atender chamada" : "recusar chamada",
            rawTranscript: cleanText,
          });
        }
      }
    }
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
    if (this.proactiveScheduler?.askWhenMissingInfo) {
      const missing = detectMissingInformation(cleanText);
      if (missing) {
        this._pendingClarification = { ...missing, createdAt: Date.now() };
        this.db.logAudit?.("clarification_asked", { commandId, intent: missing.intent });
        return {
          id,
          status: "needs_info",
          intent: missing.intent,
          reply: missing.question,
        };
      }
    }
    const offlineOnly = Boolean(this.config?.privacy?.offline_only);
    const canUseGemini = !offlineOnly && this.isIntegrationEnabled("gemini") && Boolean(process.env.GEMINI_API_KEY);
    const match = matchPluginByPhrase(cleanText, this.pluginRegistry);
    const normClean = stripWakePrefix(fixPhoneticStt(cleanText));
    const isDirectLocalPlugin = Boolean(
      match &&
        (match.plugin?.name === "personal_memory" ||
          match.plugin?.name === "proactive_control" ||
          match.plugin?.name === "action_history" ||
          match.plugin?.name === "document_search" ||
          match.plugin?.name === "offline_mode" ||
          match.plugin?.name === "memory_backup" ||
          match.plugin?.name === "reply_mode" ||
          match.plugin?.name === "web_research" ||
          match.plugin?.name === "media_collector" ||
          match.plugin?.name === "background_jobs" ||
          match.plugin?.name === "project_analyst" ||
          match.plugin?.name === "whatsapp_call" ||
          match.plugin?.name === "hotel_research" ||
          match.plugin?.name === "process_advisor" ||
          match.plugin?.name === "site_audit" ||
          match.plugin?.name === "self_diagnostics")
    );
    const isExactOrShortOffline = Boolean(
      match &&
      (isDirectLocalPlugin ||
        normClean === normalizeText(match.matchedPhrase) ||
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
      const allPersonalMemories =
        typeof this.db?.listPersonalMemories === "function"
          ? this.db.listPersonalMemories({ limit: 100 })
          : [];
      const memCfg = this.config?.memory || {};
      const relevantMemories = selectRelevantMemories(allPersonalMemories, cleanText, {
        maxItems: Number(memCfg.max_prompt_items ?? 4),
        maxTotalChars: Number(memCfg.max_prompt_chars ?? 420),
        minScore: Number(memCfg.min_relevance_score ?? 0.18),
      });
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
        sessionState: { ...this.sessionState, recentEvents, relevantMemories, userMood, dailyPersona },
        retryOptions: this.geminiRetryOptions,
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
          if (wantsSlow && !finalArgs.pacing) {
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
      if (gem.status === "offline" || gem.status === "rate_limited") {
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
        return {
          id,
          status: gem.status,
          ...(gem.retryAfterSec ? { retryAfterSec: gem.retryAfterSec } : {}),
          reply: gem.reply,
        };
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

    if (offlineOnly) {
      return {
        id,
        status: "offline",
        reply: "Modo offline ativo: apenas comandos locais básicos estão disponíveis no momento.",
      };
    }

    return {
      id,
      status: "error",
      reply: "Não reconheci esse comando localmente.",
    };
  }

  async _dispatchPlugin({ id, commandId, plugin, args, matchedPhrase, rawTranscript, suggestedReply = "" }) {
    const autonomyLevel = this.autonomyPolicy.resolve(plugin.name, plugin.risk);
    if (autonomyLevel === "nunca") {
      const reply = `Ação "${plugin.name}" bloqueada pelo nível de autonomia "nunca".`;
      this.db.logExecutedAction({
        commandId,
        actionName: plugin.name,
        riskLevel: plugin.risk,
        args: args || {},
        status: "blocked",
        resultText: reply,
      });
      this.db.recordActionJournal?.({
        commandId,
        actionName: plugin.name,
        autonomyLevel: "nunca",
        riskLevel: plugin.risk,
        status: "blocked",
        summary: reply,
        args: args || {},
      });
      return { id, status: "denied", autonomyLevel: "nunca", reply };
    }

    const trustedMedium =
      plugin.risk === "medium" &&
      SESSION_TRUSTABLE_MEDIUM_PLUGINS.has(plugin.name) &&
      this.sessionTrustedPlugins.has(plugin.name);
    if (autonomyLevel === "livre" || autonomyLevel === "avisa" || trustedMedium) {
      return this._executePlugin({
        id,
        commandId,
        plugin,
        args,
        matchedPhrase,
        rawTranscript,
        suggestedReply,
        autonomyLevel,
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
      autonomyLevel,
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
      autonomyLevel,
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

    if (pending.plugin.risk !== "high") {
      this.pendingRequests.delete(requestId);
      if (SESSION_TRUSTABLE_MEDIUM_PLUGINS.has(pending.plugin.name)) {
        this.sessionTrustedPlugins.add(pending.plugin.name);
      }
      return this._executePlugin({ id, ...pending });
    }

    // High risk: require PIN or remote confirmation on paired mobile device (+ optional anti-replay challenge phrase)
    const useChallenge = Boolean(this.config?.security?.challenge_phrase_for_high_risk);
    const mobileApprovalAvailable = Boolean(this.mobilePwaInfo || this.config?.integrations?.mobile_pwa?.enabled);
    pending.stage = "pin";
    pending.challengePhrase = useChallenge ? generateChallengePhrase() : null;

    return {
      id,
      status: "needs_pin",
      requestId,
      actionSummary: pending.plugin.description,
      challengePhrase: pending.challengePhrase,
      mobileApprovalAvailable,
      reply: mobileApprovalAvailable
        ? "Ação de risco alto. Informe seu PIN na janela de confirmação ou aprove pelo celular no Ônix Mobile."
        : "Ação de risco alto. Informe seu PIN na janela de confirmação.",
    };
  }

  listPendingApprovals(nowMs = Date.now()) {
    this._cleanupExpiredPending(nowMs);
    const list = [];
    for (const [requestId, entry] of this.pendingRequests.entries()) {
      list.push({
        requestId,
        actionName: entry.plugin?.name || "unknown",
        actionSummary: entry.plugin?.description || entry.plugin?.name || "Ação sensível",
        risk: entry.plugin?.risk || "high",
        stage: entry.stage || "spoken_confirm",
        challengePhrase: entry.challengePhrase || null,
        createdAt: entry.createdAt,
        expiresAt: entry.createdAt + this.pendingRequestTtlMs,
      });
    }
    return list;
  }

  _handlePendingStatus({ id, requestId }) {
    this._cleanupExpiredPending();
    if (this.pendingRequests.has(requestId)) {
      const entry = this.pendingRequests.get(requestId);
      return { id, status: "pending", stage: entry.stage, requestId };
    }
    const resolved = this.resolvedRequests.get(requestId);
    if (resolved) {
      return {
        id,
        status: "resolved",
        requestId,
        resolution: resolved.resolution,
        via: resolved.via,
        response: resolved.response,
      };
    }
    return { id, status: "expired", requestId };
  }

  async _handleMobileApprove({ id, requestId, approved, via = "mobile_pwa", pinOk = null, challengeAnswer = "" }) {
    const pending = this.pendingRequests.get(requestId);
    if (!pending) {
      this._cleanupExpiredPending();
      const prev = this.resolvedRequests.get(requestId);
      if (prev) {
        return { id, status: "ok", alreadyResolved: true, reply: prev.response?.reply || "Solicitação já processada." };
      }
      return { id, status: "error", reply: "Solicitação expirada ou inexistente." };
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

    if (!approved) {
      this.pendingRequests.delete(requestId);
      this.db.logConfirmation({
        commandId: pending.commandId,
        actionName: pending.plugin.name,
        confirmationType: via,
        confirmed: false,
      });
      this.db.logExecutedAction({
        commandId: pending.commandId,
        actionName: pending.plugin.name,
        riskLevel: pending.plugin.risk,
        args: pending.args,
        status: "cancelled",
        resultText: `Recusado pelo celular (${via})`,
      });
      const cancelledResp = { id, status: "ok", reply: "Ação recusada pelo celular." };
      this._rememberResolvedRequest(requestId, { resolution: "denied", via, response: cancelledResp });
      return cancelledResp;
    }

    const requirePinOnMobile = Boolean(this.config?.security?.require_pin_on_mobile);
    if (requirePinOnMobile && pinOk !== true) {
      const lockedNow = this.security.recordFailure();
      this.db.logConfirmation({
        commandId: pending.commandId,
        actionName: pending.plugin.name,
        confirmationType: `${via}+pin`,
        confirmed: false,
      });
      return {
        id,
        status: "denied",
        reply: lockedNow
          ? "Muitas falhas de PIN no celular. Sistema bloqueado temporariamente."
          : "PIN obrigatório incorreto na aprovação pelo celular.",
      };
    }

    const challengeOk =
      !pending.challengePhrase ||
      normalizeText(challengeAnswer) === normalizeText(pending.challengePhrase);
    if (!challengeOk) {
      const lockedNow = this.security.recordFailure();
      this.db.logConfirmation({
        commandId: pending.commandId,
        actionName: pending.plugin.name,
        confirmationType: `${via}+challenge`,
        confirmed: false,
      });
      return {
        id,
        status: "denied",
        reply: lockedNow
          ? "Muitas falhas de frase-desafio. Sistema bloqueado temporariamente."
          : "Frase-desafio incorreta na aprovação pelo celular.",
      };
    }

    this.pendingRequests.delete(requestId);
    this.db.logConfirmation({
      commandId: pending.commandId,
      actionName: pending.plugin.name,
      confirmationType: pending.challengePhrase ? `${via}+challenge` : via,
      confirmed: true,
    });
    this.security.recordSuccess();
    const execResp = await this._executePlugin({ id, ...pending });
    this._rememberResolvedRequest(requestId, { resolution: "approved", via, response: execResp });
    return { ...execResp, approvedVia: via };
  }

  _rememberResolvedRequest(requestId, record) {
    this.resolvedRequests.set(requestId, { ...record, resolvedAt: Date.now() });
    if (this.resolvedRequests.size > 50) {
      const cutoff = Date.now() - this.pendingRequestTtlMs;
      for (const [k, v] of this.resolvedRequests.entries()) {
        if (v.resolvedAt < cutoff) this.resolvedRequests.delete(k);
      }
    }
  }

  async _handleGuestCommand({ id, commandId, text }) {
    const cleanText = fixPhoneticStt(text);
    const normClean = stripWakePrefix(cleanText);

    const blockedDomain = detectGuestBlockedDomain(normClean);
    if (blockedDomain) {
      const reply = buildGuestBlockedReply(blockedDomain);
      this.db.logAudit?.("guest_action_blocked", { commandId, domain: blockedDomain });
      this.db.logExecutedAction({
        commandId,
        actionName: `guest_blocked_${blockedDomain}`,
        riskLevel: "low",
        status: "denied",
        resultText: reply,
      });
      return { id, status: "denied", actorRole: "guest", reply };
    }

    const match = matchPluginByPhrase(cleanText, this.pluginRegistry);
    if (match) {
      const pluginName = match.plugin?.name || "";
      if (match.plugin?.risk !== "low" || !isPluginAllowedForGuest(pluginName, {})) {
        const reply = buildGuestBlockedReply(pluginName);
        this.db.logAudit?.("guest_action_blocked", { commandId, plugin: pluginName });
        this.db.logExecutedAction({
          commandId,
          actionName: pluginName || "guest_blocked",
          riskLevel: match.plugin?.risk || "low",
          status: "denied",
          resultText: reply,
        });
        return { id, status: "denied", actorRole: "guest", reply };
      }
      const offlineOnly = Boolean(this.config?.privacy?.offline_only);
      const canUseGemini = !offlineOnly && this.isIntegrationEnabled("gemini") && Boolean(process.env.GEMINI_API_KEY);
      if (normClean === normalizeText(match.matchedPhrase) || !canUseGemini) {
        return this._executeGuestPlugin({
          id,
          commandId,
          plugin: match.plugin,
          args: {},
          matchedPhrase: match.matchedPhrase,
          rawTranscript: cleanText,
        });
      }
    }

    const offlineOnly = Boolean(this.config?.privacy?.offline_only);
    const canUseGemini = !offlineOnly && this.isIntegrationEnabled("gemini") && Boolean(process.env.GEMINI_API_KEY);
    if (canUseGemini) {
      const guestRegistry = filterPluginRegistryForGuest(this.pluginRegistry);
      const gem = await interpretWithGemini({
        transcript: cleanText,
        config: {
          ...this.config,
          integrations: { ...this.config.integrations, gemini: { ...this.config?.integrations?.gemini, enabled: true } },
        },
        pluginRegistry: guestRegistry,
        egressLogger: this.egressLogger,
        privacyAuthorized: false,
        fetchFn: this.fetchFn,
        systemProfile: null,
        history: [],
        sessionState: { guestMode: true, relevantMemories: [], recentEvents: [] },
        retryOptions: this.geminiRetryOptions,
      });
      if (gem.status === "ok") {
        const targetPlugin = gem.plugin;
        const targetArgs = gem.action?.args || {};
        if (!targetPlugin || targetPlugin.risk !== "low" || !isPluginAllowedForGuest(targetPlugin.name, targetArgs)) {
          const reply = buildGuestBlockedReply(targetPlugin?.name || "");
          this.db.logAudit?.("guest_action_blocked", { commandId, plugin: targetPlugin?.name || "unknown" });
          return { id, status: "denied", actorRole: "guest", reply };
        }
        return this._executeGuestPlugin({
          id,
          commandId,
          plugin: targetPlugin,
          args: targetArgs,
          matchedPhrase: "",
          rawTranscript: cleanText,
          suggestedReply: gem.action?.reply || "",
        });
      }
      if (gem.status === "rate_limited") {
        return {
          id,
          status: "rate_limited",
          actorRole: "guest",
          ...(gem.retryAfterSec ? { retryAfterSec: gem.retryAfterSec } : {}),
          reply: gem.reply,
        };
      }
      if (gem.status === "offline" && match && isPluginAllowedForGuest(match.plugin?.name, {})) {
        return this._executeGuestPlugin({
          id,
          commandId,
          plugin: match.plugin,
          args: {},
          matchedPhrase: match.matchedPhrase,
          rawTranscript: cleanText,
        });
      }
      return { id, status: gem.status === "offline" ? "offline" : "error", actorRole: "guest", reply: gem.reply };
    }

    return {
      id,
      status: "denied",
      actorRole: "guest",
      reply: buildGuestBlockedReply("default"),
    };
  }

  async _executeGuestPlugin({ id, commandId, plugin, args, matchedPhrase, rawTranscript, suggestedReply = "" }) {
    if (!isPluginAllowedForGuest(plugin.name, args)) {
      const reply = buildGuestBlockedReply(plugin.name);
      this.db.logAudit?.("guest_action_blocked", { commandId, plugin: plugin.name });
      return { id, status: "denied", actorRole: "guest", reply };
    }
    const ctx = {
      config: this.config,
      rootDir: this.rootDir,
      db: null, // Guests never receive DB handle
      security: this.security,
      egressLogger: this.egressLogger,
      fetchFn: this.fetchFn,
      dryRun: this.dryRun,
      telegramBot: null,
      systemProfile: null,
      sessionState: { guestMode: true },
      scheduleTimer: (seconds, label) => this._scheduleTimer(seconds, label),
      cancelTimers: () => {},
      getNextTimerRemainingSec: () => this._getNextTimerRemainingSec(),
      transcript: normalizeText(rawTranscript),
      rawTranscript,
      matchedPhrase,
      recentGreetings: [],
      isIntegrationEnabled: () => false,
      setIntegrationEnabled: () => {},
    };
    try {
      const res = await plugin.execute(args || {}, ctx);
      const finalReply = String(res?.reply || suggestedReply || "").trim();
      this.db.logExecutedAction({
        commandId,
        actionName: plugin.name,
        riskLevel: "low",
        args: args || {},
        status: res?.status || "ok",
        resultText: finalReply,
      });
      return { id, status: res?.status || "ok", actorRole: "guest", reply: finalReply };
    } catch (err) {
      return { id, status: "error", actorRole: "guest", reply: `Erro ao executar ${plugin.name}: ${err.message}` };
    }
  }

  async _handlePinVerify({ id, requestId, confirmed, pinOk, challengeAnswer }) {
    const pending = this.pendingRequests.get(requestId);
    if (!pending) {
      this._cleanupExpiredPending();
      const resolved = this.resolvedRequests.get(requestId);
      if (resolved) {
        return {
          id,
          status: resolved.response?.status || "ok",
          alreadyResolved: true,
          approvedVia: resolved.via,
          reply: resolved.response?.reply || "Ação já processada pelo celular.",
        };
      }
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

  undoLastAction() {
    const entry = this.db.getLastUndoableAction?.();
    if (!entry) {
      return { ok: false, reply: "Não há nenhuma ação recente que possa ser desfeita." };
    }
    return performUndo(entry, {
      db: this.db,
      cancelTimers: () => this._cancelTimers(),
      proactiveScheduler: this.proactiveScheduler,
      setIntegrationEnabled: (name, enabled) => this.setIntegrationEnabled(name, enabled),
    });
  }

  _buildUndoDescriptor(pluginName, args, res, prevProactiveEnabled) {
    if (res?.undo && typeof res.undo === "object" && res.undo.type) {
      return { undoType: String(res.undo.type), undoPayload: res.undo.payload || {} };
    }
    if (pluginName === "personal_memory") {
      if (res?.memory?.id) {
        return {
          undoType: "memory_remember",
          undoPayload: { memoryId: res.memory.id, content: res.memory.content, category: res.memory.category },
        };
      }
      if (Array.isArray(res?.deleted) && res.deleted.length > 0) {
        return {
          undoType: "memory_forget",
          undoPayload: { deleted: res.deleted },
        };
      }
    }
    if (pluginName === "notes" && res?.noteId) {
      return {
        undoType: "note_add",
        undoPayload: { noteId: res.noteId, content: res.content || args?.content || "" },
      };
    }
    if (pluginName === "timer" && res?.status === "ok" && !/\b(cancelar|parar)\b/i.test(String(res?.reply || ""))) {
      return { undoType: "timer_start", undoPayload: {} };
    }
    if (pluginName === "proactive_control" && typeof prevProactiveEnabled === "boolean") {
      if (this.proactiveScheduler && this.proactiveScheduler.enabled !== prevProactiveEnabled) {
        return {
          undoType: "proactivity_toggle",
          undoPayload: { previousEnabled: prevProactiveEnabled },
        };
      }
    }
    if (pluginName === "desktop_file" && res?.filePath) {
      return {
        undoType: "file_create",
        undoPayload: { filePath: res.filePath },
      };
    }
    return { undoType: "", undoPayload: {} };
  }

  async _executePlugin({
    id,
    commandId,
    plugin,
    args,
    matchedPhrase,
    rawTranscript,
    suggestedReply = "",
    autonomyLevel = null,
  }) {
    const resolvedAutonomy = autonomyLevel || this.autonomyPolicy.resolve(plugin.name, plugin.risk);
    const prevProactiveEnabled = this.proactiveScheduler?.enabled;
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
      sessionState: this.sessionState,
      proactiveScheduler: this.proactiveScheduler,
      backgroundTasks: this.backgroundTasks,
      pluginRegistry: this.pluginRegistry,
      callActionFn: this.callActionFn,
      processScannerFn: this.processScannerFn,
      undoLastAction: () => this.undoLastAction(),
      setAutonomyLevel: (actionName, level) => {
        const target = this.pluginRegistry.get?.(String(actionName).trim());
        const res = this.autonomyPolicy.setLevel(actionName, level, target?.risk || "low");
        if (res.ok) this.db.logAudit?.("autonomy_updated", res);
        return res;
      },
      getAutonomySnapshot: () => this.autonomyPolicy.snapshot(),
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
      if (res?.memoryAction === "await_remember_content") {
        this._pendingMemoryCapture = true;
      } else if (res?.memoryAction === "await_forget_all_confirm") {
        this._pendingForgetAll = true;
      } else if (Array.isArray(res?.pendingProcessCleanup) && res.pendingProcessCleanup.length > 0) {
        this._pendingProcessCleanup = {
          candidates: res.pendingProcessCleanup,
          createdAt: Date.now(),
        };
      }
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
      if (plugin.name !== "action_history") {
        const { undoType, undoPayload } = this._buildUndoDescriptor(
          plugin.name,
          args || {},
          res,
          prevProactiveEnabled
        );
        this.db.recordActionJournal?.({
          commandId,
          actionName: plugin.name,
          autonomyLevel: resolvedAutonomy,
          riskLevel: plugin.risk,
          status: res.status || "ok",
          summary: finalReply,
          args: args || {},
          undoType,
          undoPayload,
        });
      }
      if (rawTranscript && finalReply) {
        this.conversationHistory.push({ role: "user", text: rawTranscript });
        this.conversationHistory.push({ role: "model", text: finalReply });
        if (this.conversationHistory.length > 10) {
          this.conversationHistory = this.conversationHistory.slice(-10);
        }
      }
      const autonomyNotice =
        resolvedAutonomy === "avisa"
          ? `Aviso de autonomia: executei "${plugin.name}".`
          : "";
      return {
        id,
        status: res.status || "ok",
        autonomyLevel: resolvedAutonomy,
        ...(autonomyNotice ? { autonomyNotice } : {}),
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
      const owner = this.config?.profile?.owner_name || "Usuário";
      this.notifications.push(
        `${owner}, a memória livre está baixa, com ${freeMb} megabytes. Quer que eu feche alguma aba ou limpe arquivos temporários?`
      );
    }
  }
}
