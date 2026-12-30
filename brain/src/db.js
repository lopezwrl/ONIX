import fs from "node:fs";
import path from "node:path";
import Database from "better-sqlite3-multiple-ciphers";

/**
 * Encrypted SQLite (SQLCipher) storage for commands, actions, confirmations,
 * unrecognized voice attempts, integration states, and audit logs.
 */
export class EncryptedDatabase {
  constructor(dbPath, encryptionKey) {
    if (!encryptionKey || String(encryptionKey).length < 16) {
      throw new Error("Chave de criptografia do banco ausente ou muito curta.");
    }
    this.dbPath = path.resolve(dbPath);
    Object.defineProperty(this, "_backupKey", {
      value: String(encryptionKey),
      enumerable: false,
      writable: false,
    });
    fs.mkdirSync(path.dirname(this.dbPath), { recursive: true });

    this.db = new Database(this.dbPath);
    const escapedKey = String(encryptionKey).replace(/'/g, "''");
    this.db.pragma("cipher = 'sqlcipher'");
    this.db.pragma(`key = '${escapedKey}'`);
    this.db.pragma("foreign_keys = ON");
    this.db.pragma("journal_mode = WAL");
    this._migrate();
  }

  _migrate() {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS heard_commands (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        transcript TEXT NOT NULL,
        confidence REAL NOT NULL DEFAULT 0.0,
        speaker_verified INTEGER NOT NULL DEFAULT 0,
        speaker_score REAL NOT NULL DEFAULT 0.0,
        created_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime'))
      );

      CREATE TABLE IF NOT EXISTS executed_actions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        command_id INTEGER,
        action_name TEXT NOT NULL,
        risk_level TEXT NOT NULL,
        args_json TEXT NOT NULL DEFAULT '{}',
        status TEXT NOT NULL,
        result_text TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime')),
        FOREIGN KEY (command_id) REFERENCES heard_commands(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS confirmations (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        command_id INTEGER,
        action_name TEXT NOT NULL,
        confirmation_type TEXT NOT NULL,
        confirmed INTEGER NOT NULL,
        created_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime')),
        FOREIGN KEY (command_id) REFERENCES heard_commands(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS unrecognized_voice_attempts (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        transcript TEXT NOT NULL DEFAULT '',
        speaker_score REAL NOT NULL DEFAULT 0.0,
        created_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime'))
      );

      CREATE TABLE IF NOT EXISTS connected_integrations (
        name TEXT PRIMARY KEY,
        enabled INTEGER NOT NULL DEFAULT 0,
        connected INTEGER NOT NULL DEFAULT 0,
        updated_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime'))
      );

      CREATE TABLE IF NOT EXISTS audit_log (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        event_type TEXT NOT NULL,
        details_json TEXT NOT NULL DEFAULT '{}',
        created_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime'))
      );

      CREATE TABLE IF NOT EXISTS notes (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        content TEXT NOT NULL,
        created_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime'))
      );

      CREATE TABLE IF NOT EXISTS scheduled_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        summary TEXT NOT NULL,
        start_iso TEXT NOT NULL,
        end_iso TEXT NOT NULL,
        when_label TEXT NOT NULL DEFAULT '',
        google_event_id TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime'))
      );

      CREATE TABLE IF NOT EXISTS email_preferences (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        kind TEXT NOT NULL,
        value TEXT NOT NULL,
        created_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime')),
        UNIQUE(kind, value)
      );

      CREATE TABLE IF NOT EXISTS companion_memories (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        mood TEXT NOT NULL DEFAULT 'neutral',
        summary TEXT NOT NULL,
        created_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime'))
      );

      CREATE TABLE IF NOT EXISTS study_topics (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        topic TEXT NOT NULL,
        notes TEXT NOT NULL DEFAULT '',
        review_count INTEGER NOT NULL DEFAULT 0,
        last_reviewed_at TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime'))
      );

      CREATE TABLE IF NOT EXISTS personal_memories (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        category TEXT NOT NULL CHECK(category IN ('preference', 'routine', 'project', 'person')),
        memory_key TEXT NOT NULL DEFAULT '',
        content TEXT NOT NULL,
        tags TEXT NOT NULL DEFAULT '',
        source TEXT NOT NULL DEFAULT 'user',
        created_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime')),
        updated_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime'))
      );

      CREATE INDEX IF NOT EXISTS idx_personal_memories_category_updated
        ON personal_memories(category, updated_at DESC);

      CREATE TABLE IF NOT EXISTS action_journal (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        command_id INTEGER,
        action_name TEXT NOT NULL,
        autonomy_level TEXT NOT NULL DEFAULT 'livre',
        risk_level TEXT NOT NULL DEFAULT 'low',
        status TEXT NOT NULL DEFAULT 'ok',
        summary TEXT NOT NULL DEFAULT '',
        args_json TEXT NOT NULL DEFAULT '{}',
        undo_type TEXT NOT NULL DEFAULT '',
        undo_payload_json TEXT NOT NULL DEFAULT '{}',
        undone INTEGER NOT NULL DEFAULT 0,
        undone_at TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime'))
      );

      CREATE INDEX IF NOT EXISTS idx_action_journal_id_undone
        ON action_journal(undone, id DESC);

      CREATE TABLE IF NOT EXISTS email_drafts (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        recipient TEXT NOT NULL DEFAULT '',
        subject TEXT NOT NULL,
        body TEXT NOT NULL,
        created_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime'))
      );
    `);
  }

  addEmailDraft({ to = "", subject, body }) {
    const cleanSubject = String(subject || "").trim().slice(0, 160);
    const cleanBody = String(body || "").trim().slice(0, 4000);
    if (!cleanSubject || !cleanBody) return null;
    const info = this.db
      .prepare(`INSERT INTO email_drafts (recipient, subject, body) VALUES (?, ?, ?)`)
      .run(String(to || "").trim().slice(0, 160), cleanSubject, cleanBody);
    const id = Number(info.lastInsertRowid);
    this.logAudit("email_draft_saved", { draftId: id, recipient: String(to || "").trim() });
    return id;
  }

  listEmailDrafts(limit = 10) {
    return this.db
      .prepare(`SELECT id, recipient, subject, body, created_at FROM email_drafts ORDER BY id DESC LIMIT ?`)
      .all(Math.max(1, Math.min(50, Number(limit) || 10)));
  }

  deleteEmailDraftById(id) {
    const res = this.db.prepare(`DELETE FROM email_drafts WHERE id = ?`).run(Number(id));
    return res.changes > 0;
  }

  recordActionJournal({
    commandId = null,
    actionName,
    autonomyLevel = "livre",
    riskLevel = "low",
    status = "ok",
    summary = "",
    args = {},
    undoType = "",
    undoPayload = null,
  }) {
    const info = this.db
      .prepare(
        `INSERT INTO action_journal
          (command_id, action_name, autonomy_level, risk_level, status, summary, args_json, undo_type, undo_payload_json)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        commandId,
        String(actionName || "unknown"),
        String(autonomyLevel || "livre"),
        String(riskLevel || "low"),
        String(status || "ok"),
        String(summary || "").slice(0, 300),
        JSON.stringify(args || {}),
        String(undoType || ""),
        JSON.stringify(undoPayload || {})
      );
    return Number(info.lastInsertRowid);
  }

  listActionJournal(limit = 20) {
    const maxRows = Math.max(1, Math.min(200, Number(limit) || 20));
    return this.db
      .prepare(
        `SELECT id, command_id, action_name, autonomy_level, risk_level, status, summary,
                args_json, undo_type, undo_payload_json, undone, undone_at, created_at
         FROM action_journal
         ORDER BY id DESC
         LIMIT ?`
      )
      .all(maxRows);
  }

  getLastUndoableAction() {
    return (
      this.db
        .prepare(
          `SELECT id, command_id, action_name, autonomy_level, risk_level, status, summary,
                  args_json, undo_type, undo_payload_json, undone, undone_at, created_at
           FROM action_journal
           WHERE undone = 0 AND undo_type != ''
           ORDER BY id DESC
           LIMIT 1`
        )
        .get() || null
    );
  }

  markActionUndone(id, detail = "") {
    const res = this.db
      .prepare(
        `UPDATE action_journal
         SET undone = 1,
             undone_at = datetime('now', 'localtime')
         WHERE id = ? AND undone = 0`
      )
      .run(Number(id));
    if (res.changes > 0) {
      this.logAudit("action_undone", { journalId: Number(id), detail: String(detail || "") });
    }
    return res.changes > 0;
  }

  deleteNoteById(id) {
    const res = this.db.prepare(`DELETE FROM notes WHERE id = ?`).run(Number(id));
    return res.changes > 0;
  }

  deleteScheduledEventById(id) {
    const res = this.db.prepare(`DELETE FROM scheduled_events WHERE id = ?`).run(Number(id));
    return res.changes > 0;
  }

  upsertPersonalMemory({ category = "preference", key = "", content, tags = [], source = "user" }) {
    const validCategories = new Set(["preference", "routine", "project", "person"]);
    const cleanCategory = validCategories.has(String(category || "").toLowerCase().trim())
      ? String(category).toLowerCase().trim()
      : "preference";
    const cleanContent = String(content || "").replace(/\s+/g, " ").trim().slice(0, 400);
    if (!cleanContent) return null;
    const cleanKey = String(key || "").replace(/\s+/g, " ").trim().slice(0, 120);
    const cleanTags = Array.isArray(tags)
      ? tags.map((t) => String(t || "").trim().toLowerCase()).filter(Boolean).slice(0, 10).join(",")
      : String(tags || "").trim().toLowerCase().slice(0, 200);
    const cleanSource = String(source || "user").trim().slice(0, 40) || "user";

    let existing = null;
    if (cleanKey) {
      existing = this.db
        .prepare(
          `SELECT id FROM personal_memories
           WHERE category = ? AND lower(memory_key) = lower(?)
           LIMIT 1`
        )
        .get(cleanCategory, cleanKey);
    }
    if (!existing) {
      existing = this.db
        .prepare(
          `SELECT id FROM personal_memories
           WHERE category = ? AND lower(content) = lower(?)
           LIMIT 1`
        )
        .get(cleanCategory, cleanContent);
    }

    if (existing) {
      this.db
        .prepare(
          `UPDATE personal_memories
           SET memory_key = CASE WHEN ? != '' THEN ? ELSE memory_key END,
               content = ?,
               tags = CASE WHEN ? != '' THEN ? ELSE tags END,
               source = ?,
               updated_at = datetime('now', 'localtime')
           WHERE id = ?`
        )
        .run(cleanKey, cleanKey, cleanContent, cleanTags, cleanTags, cleanSource, existing.id);
      this.logAudit("personal_memory_updated", { memoryId: existing.id, category: cleanCategory });
      return {
        ...this.getPersonalMemoryById(existing.id),
        updated: true,
      };
    }

    const info = this.db
      .prepare(
        `INSERT INTO personal_memories (category, memory_key, content, tags, source)
         VALUES (?, ?, ?, ?, ?)`
      )
      .run(cleanCategory, cleanKey, cleanContent, cleanTags, cleanSource);
    const id = Number(info.lastInsertRowid);
    this.logAudit("personal_memory_added", { memoryId: id, category: cleanCategory });
    return {
      ...this.getPersonalMemoryById(id),
      updated: false,
    };
  }

  getPersonalMemoryById(id) {
    return (
      this.db
        .prepare(
          `SELECT id, category, memory_key, content, tags, source, created_at, updated_at
           FROM personal_memories
           WHERE id = ?`
        )
        .get(Number(id)) || null
    );
  }

  listPersonalMemories({ category = "", query = "", limit = 50 } = {}) {
    const cleanCategory = String(category || "").toLowerCase().trim();
    const cleanQuery = String(query || "").trim();
    const maxRows = Math.max(1, Math.min(200, Number(limit) || 50));

    const where = [];
    const params = [];
    if (cleanCategory) {
      where.push("category = ?");
      params.push(cleanCategory);
    }
    if (cleanQuery) {
      where.push("(lower(content) LIKE lower(?) OR lower(memory_key) LIKE lower(?) OR lower(tags) LIKE lower(?))");
      const like = `%${cleanQuery}%`;
      params.push(like, like, like);
    }

    const sql = `
      SELECT id, category, memory_key, content, tags, source, created_at, updated_at
      FROM personal_memories
      ${where.length ? `WHERE ${where.join(" AND ")}` : ""}
      ORDER BY updated_at DESC, id DESC
      LIMIT ?
    `;
    return this.db.prepare(sql).all(...params, maxRows);
  }

  forgetPersonalMemory({ id = null, ids = null, category = "", all = false } = {}) {
    if (id !== null && id !== undefined) {
      const row = this.getPersonalMemoryById(id);
      if (!row) return { deletedCount: 0, deleted: [] };
      const res = this.db.prepare(`DELETE FROM personal_memories WHERE id = ?`).run(Number(id));
      if (res.changes > 0) {
        this.logAudit("personal_memory_forgotten", { memoryIds: [Number(id)], category: row.category });
      }
      return { deletedCount: res.changes, deleted: res.changes > 0 ? [row] : [] };
    }

    if (Array.isArray(ids) && ids.length > 0) {
      const numericIds = [...new Set(ids.map((n) => Number(n)).filter((n) => Number.isInteger(n) && n > 0))];
      if (!numericIds.length) return { deletedCount: 0, deleted: [] };
      const placeholders = numericIds.map(() => "?").join(", ");
      const rows = this.db
        .prepare(
          `SELECT id, category, memory_key, content, tags, source, created_at, updated_at
           FROM personal_memories
           WHERE id IN (${placeholders})`
        )
        .all(...numericIds);
      if (!rows.length) return { deletedCount: 0, deleted: [] };
      const res = this.db.prepare(`DELETE FROM personal_memories WHERE id IN (${placeholders})`).run(...numericIds);
      this.logAudit("personal_memory_forgotten", { memoryIds: rows.map((r) => r.id) });
      return { deletedCount: res.changes, deleted: rows };
    }

    if (all) {
      const cleanCategory = String(category || "").toLowerCase().trim();
      const rows = this.listPersonalMemories({ category: cleanCategory, limit: 200 });
      const res = cleanCategory
        ? this.db.prepare(`DELETE FROM personal_memories WHERE category = ?`).run(cleanCategory)
        : this.db.prepare(`DELETE FROM personal_memories`).run();
      if (res.changes > 0) {
        this.logAudit("personal_memory_forgotten", { all: true, category: cleanCategory || "all", count: res.changes });
      }
      return { deletedCount: res.changes, deleted: rows };
    }

    return { deletedCount: 0, deleted: [] };
  }

  addStudyTopic(topic, notes = "") {
    const clean = String(topic || "").trim().slice(0, 120);
    if (!clean) return null;
    const info = this.db
      .prepare(`INSERT INTO study_topics (topic, notes) VALUES (?, ?)`)
      .run(clean, String(notes || "").trim().slice(0, 500));
    this.logAudit("study_topic_added", { studyId: info.lastInsertRowid, topic: clean });
    return Number(info.lastInsertRowid);
  }

  listStudyTopics(limit = 10) {
    return this.db
      .prepare(
        `SELECT id, topic, notes, review_count, last_reviewed_at, created_at
         FROM study_topics
         ORDER BY review_count ASC, id DESC
         LIMIT ?`
      )
      .all(limit);
  }

  markStudyReviewed(id) {
    const res = this.db
      .prepare(
        `UPDATE study_topics
         SET review_count = review_count + 1,
             last_reviewed_at = datetime('now', 'localtime')
         WHERE id = ?`
      )
      .run(Number(id));
    return res.changes > 0;
  }

  getSuccessfulActionHistory(limit = 300) {
    return this.db
      .prepare(
        `SELECT action_name, args_json, created_at
         FROM executed_actions
         WHERE status = 'ok'
         ORDER BY id DESC
         LIMIT ?`
      )
      .all(limit);
  }

  addCompanionMemory(mood, summary) {
    const cleanSummary = String(summary || "").trim().slice(0, 240);
    if (!cleanSummary) return false;
    this.db
      .prepare(`INSERT INTO companion_memories (mood, summary) VALUES (?, ?)`)
      .run(String(mood || "neutral").trim(), cleanSummary);
    return true;
  }

  listCompanionMemories(limit = 6) {
    return this.db
      .prepare(`SELECT id, mood, summary, created_at FROM companion_memories ORDER BY id DESC LIMIT ?`)
      .all(limit);
  }

  addScheduledEvent({ summary, startIso, endIso, whenLabel = "", googleEventId = "" }) {
    const info = this.db
      .prepare(
        `INSERT INTO scheduled_events (summary, start_iso, end_iso, when_label, google_event_id)
         VALUES (?, ?, ?, ?, ?)`
      )
      .run(
        String(summary || "").trim(),
        String(startIso || ""),
        String(endIso || ""),
        String(whenLabel || ""),
        String(googleEventId || "")
      );
    this.logAudit("scheduled_event_added", { eventId: info.lastInsertRowid, summary: String(summary || "") });
    return Number(info.lastInsertRowid);
  }

  listScheduledEvents(query = "", limit = 15) {
    const q = String(query || "").trim();
    if (q) {
      return this.db
        .prepare(
          `SELECT id, summary, start_iso, end_iso, when_label, google_event_id, created_at
           FROM scheduled_events
           WHERE lower(summary) LIKE lower(?)
           ORDER BY id DESC LIMIT ?`
        )
        .all(`%${q}%`, limit);
    }
    return this.db
      .prepare(
        `SELECT id, summary, start_iso, end_iso, when_label, google_event_id, created_at
         FROM scheduled_events
         ORDER BY id DESC LIMIT ?`
      )
      .all(limit);
  }

  addEmailPreference(kind, value) {
    const cleanKind = String(kind || "").trim().toLowerCase();
    const cleanVal = String(value || "").trim();
    if (!cleanKind || !cleanVal) return false;
    this.db
      .prepare(`INSERT OR IGNORE INTO email_preferences (kind, value) VALUES (?, ?)`)
      .run(cleanKind, cleanVal);
    this.logAudit("email_preference_added", { kind: cleanKind, value: cleanVal });
    return true;
  }

  removeEmailPreference(kind, value) {
    const cleanKind = String(kind || "").trim().toLowerCase();
    const cleanVal = String(value || "").trim().toLowerCase();
    const res = this.db
      .prepare(`DELETE FROM email_preferences WHERE kind = ? AND lower(value) = ?`)
      .run(cleanKind, cleanVal);
    return res.changes > 0;
  }

  getEmailPreferences() {
    const rows = this.db
      .prepare(`SELECT kind, value FROM email_preferences ORDER BY id ASC`)
      .all();
    const interests = [];
    const vipSenders = [];
    const blockedSenders = [];
    for (const r of rows) {
      if (r.kind === "interest") interests.push(r.value);
      else if (r.kind === "vip") vipSenders.push(r.value);
      else if (r.kind === "blocked") blockedSenders.push(r.value);
    }
    return { interests, vipSenders, blockedSenders };
  }

  addNote(content) {
    const info = this.db.prepare(`INSERT INTO notes (content) VALUES (?)`).run(String(content).trim());
    this.logAudit("note_added", { noteId: info.lastInsertRowid });
    return Number(info.lastInsertRowid);
  }

  listNotes(query = "", limit = 10) {
    const q = String(query || "").trim();
    if (q) {
      return this.db
        .prepare(`SELECT id, content, created_at FROM notes WHERE content LIKE ? ORDER BY id DESC LIMIT ?`)
        .all(`%${q}%`, limit);
    }
    return this.db.prepare(`SELECT id, content, created_at FROM notes ORDER BY id DESC LIMIT ?`).all(limit);
  }

  logHeardCommand({ transcript, confidence = 0, speakerVerified = false, speakerScore = 0 }) {
    const stmt = this.db.prepare(
      `INSERT INTO heard_commands (transcript, confidence, speaker_verified, speaker_score)
       VALUES (?, ?, ?, ?)`
    );
    const info = stmt.run(transcript, confidence, speakerVerified ? 1 : 0, speakerScore);
    if (!speakerVerified) {
      this.db
        .prepare(`INSERT INTO unrecognized_voice_attempts (transcript, speaker_score) VALUES (?, ?)`)
        .run(transcript, speakerScore);
    }
    this.logAudit("heard_command", { commandId: info.lastInsertRowid, speakerVerified, speakerScore });
    return Number(info.lastInsertRowid);
  }

  logExecutedAction({ commandId = null, actionName, riskLevel, args = {}, status, resultText = "" }) {
    this.db
      .prepare(
        `INSERT INTO executed_actions (command_id, action_name, risk_level, args_json, status, result_text)
         VALUES (?, ?, ?, ?, ?, ?)`
      )
      .run(commandId, actionName, riskLevel, JSON.stringify(args), status, resultText);
    this.logAudit("executed_action", { commandId, actionName, riskLevel, status });
  }

  logConfirmation({ commandId = null, actionName, confirmationType, confirmed }) {
    this.db
      .prepare(
        `INSERT INTO confirmations (command_id, action_name, confirmation_type, confirmed)
         VALUES (?, ?, ?, ?)`
      )
      .run(commandId, actionName, confirmationType, confirmed ? 1 : 0);
  }

  logAudit(eventType, details = {}) {
    this.db
      .prepare(`INSERT INTO audit_log (event_type, details_json) VALUES (?, ?)`)
      .run(eventType, JSON.stringify(details));
  }

  setIntegrationState(name, { enabled, connected }) {
    this.db
      .prepare(
        `INSERT INTO connected_integrations (name, enabled, connected, updated_at)
         VALUES (?, ?, ?, datetime('now', 'localtime'))
         ON CONFLICT(name) DO UPDATE SET
           enabled = excluded.enabled,
           connected = excluded.connected,
           updated_at = datetime('now', 'localtime')`
      )
      .run(name, enabled ? 1 : 0, connected ? 1 : 0);
  }

  getIntegrationState(name) {
    return this.db
      .prepare(`SELECT name, enabled, connected, updated_at FROM connected_integrations WHERE name = ?`)
      .get(name);
  }

  getRecentHistory(limit = 50) {
    return this.db
      .prepare(
        `SELECT h.id, h.transcript, h.confidence, h.speaker_verified, h.created_at,
                a.action_name, a.risk_level, a.status, a.result_text
         FROM heard_commands h
         LEFT JOIN executed_actions a ON a.command_id = h.id
         ORDER BY h.id DESC
         LIMIT ?`
      )
      .all(limit);
  }

  queryHistoryByDay(dayOffset = 0, limit = 25) {
    const offsetStr = dayOffset === 0 ? "0 days" : `${dayOffset} days`;
    return this.db
      .prepare(
        `SELECT h.id, h.transcript, h.speaker_verified, h.created_at,
                a.action_name, a.status, a.result_text
         FROM heard_commands h
         LEFT JOIN executed_actions a ON a.command_id = h.id
         WHERE date(h.created_at) = date('now', 'localtime', ?)
         ORDER BY h.id ASC
         LIMIT ?`
      )
      .all(offsetStr, limit);
  }

  purgeOlderThan(days, maxRows = 500) {
    let totalDeleted = 0;
    if (Number.isFinite(days) && days > 0) {
      const param = `-${Math.floor(days)} days`;
      const r1 = this.db
        .prepare(`DELETE FROM heard_commands WHERE created_at < datetime('now', 'localtime', ?)`)
        .run(param);
      const r2 = this.db
        .prepare(`DELETE FROM unrecognized_voice_attempts WHERE created_at < datetime('now', 'localtime', ?)`)
        .run(param);
      const r3 = this.db
        .prepare(`DELETE FROM audit_log WHERE created_at < datetime('now', 'localtime', ?)`)
        .run(param);
      totalDeleted += r1.changes + r2.changes + r3.changes;
    }

    // Clean orphaned child rows left from earlier sessions before foreign_keys=ON
    totalDeleted += this.db
      .prepare(`DELETE FROM executed_actions WHERE command_id IS NOT NULL AND command_id NOT IN (SELECT id FROM heard_commands)`)
      .run().changes;
    totalDeleted += this.db
      .prepare(`DELETE FROM confirmations WHERE command_id IS NOT NULL AND command_id NOT IN (SELECT id FROM heard_commands)`)
      .run().changes;

    if (Number.isFinite(maxRows) && maxRows > 0) {
      const cap = Math.floor(maxRows);
      for (const table of ["heard_commands", "unrecognized_voice_attempts", "audit_log"]) {
        const res = this.db
          .prepare(`DELETE FROM ${table} WHERE id NOT IN (SELECT id FROM ${table} ORDER BY id DESC LIMIT ?)`)
          .run(cap);
        totalDeleted += res.changes;
      }
    }

    this.compact({ vacuum: totalDeleted > 0 });
    return totalDeleted;
  }

  compact({ vacuum = false } = {}) {
    try {
      this.db.pragma("wal_checkpoint(TRUNCATE)");
      if (vacuum) {
        this.db.exec("VACUUM");
        this.db.pragma("wal_checkpoint(TRUNCATE)");
      }
    } catch {
      // Non-fatal if DB is busy
    }
  }

  exportAll() {
    return {
      exportedAt: new Date().toISOString(),
      heardCommands: this.db.prepare(`SELECT * FROM heard_commands ORDER BY id ASC`).all(),
      executedActions: this.db.prepare(`SELECT * FROM executed_actions ORDER BY id ASC`).all(),
      confirmations: this.db.prepare(`SELECT * FROM confirmations ORDER BY id ASC`).all(),
      unrecognizedVoiceAttempts: this.db
        .prepare(`SELECT * FROM unrecognized_voice_attempts ORDER BY id ASC`)
        .all(),
      integrations: this.db.prepare(`SELECT * FROM connected_integrations ORDER BY name ASC`).all(),
      personalMemories: this.db.prepare(`SELECT * FROM personal_memories ORDER BY id ASC`).all(),
      actionJournal: this.db.prepare(`SELECT * FROM action_journal ORDER BY id ASC`).all(),
      emailDrafts: this.db.prepare(`SELECT * FROM email_drafts ORDER BY id ASC`).all(),
    };
  }

  wipeAll() {
    this.db.exec(`
      DELETE FROM executed_actions;
      DELETE FROM confirmations;
      DELETE FROM heard_commands;
      DELETE FROM unrecognized_voice_attempts;
      DELETE FROM audit_log;
      DELETE FROM scheduled_events;
      DELETE FROM email_preferences;
      DELETE FROM companion_memories;
      DELETE FROM study_topics;
      DELETE FROM personal_memories;
      DELETE FROM action_journal;
      DELETE FROM email_drafts;
    `);
  }

  close() {
    this.compact();
    this.db.close();
  }
}
