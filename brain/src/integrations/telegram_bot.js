/**
 * Lightweight Telegram Bot long-polling bridge (zero external deps).
 * Locked strictly to TELEGRAM_ALLOWED_CHAT_ID.
 */
export class TelegramBotBridge {
  constructor({
    token = process.env.TELEGRAM_BOT_TOKEN,
    allowedChatId = process.env.TELEGRAM_ALLOWED_CHAT_ID,
    router,
    egressLogger,
    fetchFn = fetch,
    pollIntervalMs = 2500,
  }) {
    this.token = token || "";
    this.allowedChatId = allowedChatId ? String(allowedChatId).trim() : "";
    this.router = router;
    this.egressLogger = egressLogger;
    this.fetchFn = fetchFn;
    this.pollIntervalMs = pollIntervalMs;

    this._running = false;
    this._offset = 0;
    this._timer = null;
    this._pendingFlow = new Map(); // chatId -> { type: 'confirm'|'pin'|'challenge', requestId, ... }
    this._recentTimestamps = [];
    this.maxMessagesPerMinute = 20;
  }

  _isAuthorizedChat(chatId) {
    const clean = String(chatId ?? "").trim();
    return Boolean(this.allowedChatId && clean && clean === this.allowedChatId);
  }

  get isConfigured() {
    return Boolean(this.token && this.allowedChatId);
  }

  start() {
    if (this._running || !this.isConfigured) return false;
    this._running = true;
    this._scheduleNext(200);
    return true;
  }

  stop() {
    this._running = false;
    if (this._timer) {
      clearTimeout(this._timer);
      this._timer = null;
    }
  }

  _scheduleNext(delayMs) {
    if (!this._running) return;
    this._timer = setTimeout(() => {
      this.pollOnce().finally(() => {
        if (this._running) this._scheduleNext(this.pollIntervalMs);
      });
    }, delayMs);
  }

  async sendMessage(chatId, text) {
    if (!this.token || !chatId) return { status: "error", reply: "Telegram não configurado." };
    if (!this._isAuthorizedChat(chatId)) {
      this.router?.db?.logAudit?.("telegram_blocked_egress", { chatId: String(chatId) });
      return { status: "denied", reply: "Chat não autorizado." };
    }
    const url = `https://api.telegram.org/bot${this.token}/sendMessage`;
    const body = JSON.stringify({ chat_id: chatId, text: String(text || "").slice(0, 4000) });
    this.egressLogger.log({
      destination: "https://api.telegram.org/bot<redacted>/sendMessage",
      category: "telegram_bot",
      byteCount: Buffer.byteLength(body, "utf8"),
      summary: "Envio de mensagem para o celular via Telegram",
      authorizedByVoice: true,
    });
    try {
      const res = await this.fetchFn(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body,
        signal: AbortSignal.timeout(8000),
      });
      return res.ok ? { status: "ok" } : { status: "error", reply: `Telegram HTTP ${res.status}` };
    } catch {
      return { status: "offline", reply: "Sem internet para enviar mensagem ao Telegram." };
    }
  }

  async pollOnce() {
    if (!this.isConfigured) return [];
    const url = `https://api.telegram.org/bot${this.token}/getUpdates?timeout=1&offset=${this._offset}`;
    try {
      const res = await this.fetchFn(url, { signal: AbortSignal.timeout(6000) });
      if (!res.ok) return [];
      const data = await res.json();
      const updates = Array.isArray(data.result) ? data.result : [];
      const handled = [];
      for (const upd of updates) {
        this._offset = Math.max(this._offset, Number(upd.update_id || 0) + 1);
        const msg = upd.message;
        if (!msg || !msg.text) continue;
        const chatId = String(msg.chat?.id ?? "");
        const resMsg = await this.handleIncomingText(chatId, msg.text);
        handled.push(resMsg);
      }
      return handled;
    } catch {
      return [];
    }
  }

  async handleIncomingText(chatId, rawText) {
    if (!this._isAuthorizedChat(chatId)) {
      this.router.db.logAudit("telegram_unauthorized_chat", { chatId: String(chatId ?? "") });
      return { status: "denied", reply: "Chat não autorizado." };
    }

    const now = Date.now();
    this._recentTimestamps = this._recentTimestamps.filter((ts) => now - ts < 60_000);
    if (this._recentTimestamps.length >= this.maxMessagesPerMinute) {
      this.router.db.logAudit("telegram_rate_limited", { chatId: String(chatId) });
      return { status: "rate_limited", reply: "Muitas mensagens em sequência pelo Telegram. Aguarde um instante." };
    }
    this._recentTimestamps.push(now);

    const text = String(rawText || "").trim();
    const pending = this._pendingFlow.get(chatId);
    let resp;

    if (pending?.type === "confirm") {
      const low = text.toLowerCase();
      const confirmed = ["sim", "s", "ok", "confirmo", "pode"].includes(low);
      this._pendingFlow.delete(chatId);
      resp = await this.router.handleMessage({
        id: `tg-${Date.now()}`,
        type: "confirm",
        requestId: pending.requestId,
        confirmed,
      });
    } else if (pending?.type === "pin") {
      this._pendingFlow.delete(chatId);
      const pinValid =
        typeof this.router.verifyRemotePin === "function" ? this.router.verifyRemotePin(text) : false;
      if (pending.challengePhrase) {
        this._pendingFlow.set(chatId, {
          type: "challenge",
          requestId: pending.requestId,
          pinValid,
          challengePhrase: pending.challengePhrase,
        });
        const promptMsg = `PIN recebido. Agora digite exatamente a frase-desafio: ${pending.challengePhrase}`;
        await this.sendMessage(chatId, promptMsg);
        return {
          status: "needs_challenge",
          requestId: pending.requestId,
          challengePhrase: pending.challengePhrase,
          reply: promptMsg,
        };
      }
      resp = await this.router.handleMessage({
        id: `tg-${Date.now()}`,
        type: "pin_verify",
        requestId: pending.requestId,
        confirmed: true,
        pinOk: pinValid,
        challengeAnswer: "",
      });
    } else if (pending?.type === "challenge") {
      this._pendingFlow.delete(chatId);
      resp = await this.router.handleMessage({
        id: `tg-${Date.now()}`,
        type: "pin_verify",
        requestId: pending.requestId,
        confirmed: true,
        pinOk: Boolean(pending.pinValid),
        challengeAnswer: text,
      });
    } else {
      resp = await this.router.handleMessage({
        id: `tg-${Date.now()}`,
        type: "command",
        text,
        confidence: 1.0,
        speakerVerified: true,
        speakerScore: 1.0,
      });
    }

    if (resp.status === "needs_confirmation") {
      this._pendingFlow.set(chatId, { type: "confirm", requestId: resp.requestId });
    } else if (resp.status === "needs_pin") {
      this._pendingFlow.set(chatId, {
        type: "pin",
        requestId: resp.requestId,
        challengePhrase: resp.challengePhrase || null,
      });
    }

    await this.sendMessage(chatId, resp.reply || "Comando processado.");
    return resp;
  }
}
