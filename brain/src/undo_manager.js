import fs from "node:fs";
import path from "node:path";

/**
 * Reverses supported actions stored in the encrypted SQLCipher action_journal.
 */
export function performUndo(entry, { db, cancelTimers, proactiveScheduler, setIntegrationEnabled } = {}) {
  if (!entry || !entry.undo_type) {
    return { ok: false, reply: "Esta ação não pode ser desfeita." };
  }

  let payload = {};
  try {
    payload = JSON.parse(entry.undo_payload_json || "{}");
  } catch {
    payload = {};
  }

  switch (entry.undo_type) {
    case "memory_remember": {
      if (payload.previousContent) {
        db?.upsertPersonalMemory?.({
          category: payload.category || "preference",
          key: payload.memory_key || "",
          content: payload.previousContent,
          tags: payload.previousTags || "",
          source: "undo",
        });
        db?.markActionUndone?.(entry.id, "Memória restaurada para versão anterior");
        return { ok: true, reply: `Desfeito: restaurei a memória anterior ("${payload.previousContent}").` };
      }
      if (payload.memoryId) {
        db?.forgetPersonalMemory?.({ id: payload.memoryId });
        db?.markActionUndone?.(entry.id, `Memória #${payload.memoryId} removida`);
        return { ok: true, reply: `Desfeito: removi a memória "${payload.content || entry.summary}".` };
      }
      return { ok: false, reply: "Não encontrei o identificador da memória para desfazer." };
    }

    case "memory_forget": {
      const deleted = Array.isArray(payload.deleted) ? payload.deleted : [];
      if (!deleted.length) {
        return { ok: false, reply: "Não há memórias registradas para restaurar." };
      }
      for (const item of deleted) {
        db?.upsertPersonalMemory?.({
          category: item.category || "preference",
          key: item.memory_key || "",
          content: item.content,
          tags: item.tags || "",
          source: "undo_restore",
        });
      }
      db?.markActionUndone?.(entry.id, `${deleted.length} memória(s) restaurada(s)`);
      return {
        ok: true,
        reply: `Desfeito: restaurei ${deleted.length} memória(s) que haviam sido esquecidas.`,
      };
    }

    case "note_add": {
      if (payload.noteId && db?.deleteNoteById?.(payload.noteId)) {
        db?.markActionUndone?.(entry.id, `Nota #${payload.noteId} removida`);
        return { ok: true, reply: `Desfeito: removi a nota "${payload.content || ""}".` };
      }
      return { ok: false, reply: "A nota já não existe para ser desfeita." };
    }

    case "event_add": {
      if (payload.eventId && db?.deleteScheduledEventById?.(payload.eventId)) {
        db?.markActionUndone?.(entry.id, `Evento local #${payload.eventId} removido`);
        return { ok: true, reply: `Desfeito: removi o compromisso local "${payload.summary || ""}".` };
      }
      return { ok: false, reply: "O compromisso local já não existe para ser desfeito." };
    }

    case "event_restore": {
      const ev = payload.event;
      if (ev && ev.summary && db?.addScheduledEvent) {
        db.addScheduledEvent({
          summary: ev.summary,
          startIso: ev.start_iso || ev.startIso || "",
          endIso: ev.end_iso || ev.endIso || "",
          whenLabel: ev.when_label || ev.whenLabel || "",
          googleEventId: ev.google_event_id || ev.googleEventId || "",
        });
        db?.markActionUndone?.(entry.id, `Evento local "${ev.summary}" restaurado`);
        return { ok: true, reply: `Desfeito: restaurei o compromisso "${ev.summary}".` };
      }
      return { ok: false, reply: "Não foi possível restaurar o compromisso." };
    }

    case "timer_start": {
      cancelTimers?.();
      db?.markActionUndone?.(entry.id, "Timer cancelado");
      return { ok: true, reply: "Desfeito: cancelei o timer recém-criado." };
    }

    case "proactivity_toggle": {
      if (typeof payload.previousEnabled === "boolean" && proactiveScheduler) {
        proactiveScheduler.setEnabled(payload.previousEnabled);
        setIntegrationEnabled?.("proactivity", payload.previousEnabled);
        db?.markActionUndone?.(entry.id, `Proatividade restaurada para ${payload.previousEnabled}`);
        return {
          ok: true,
          reply: `Desfeito: proatividade voltou para ${payload.previousEnabled ? "ativada" : "desligada"}.`,
        };
      }
      return { ok: false, reply: "Não foi possível restaurar o estado anterior da proatividade." };
    }

    case "email_draft_add": {
      if (payload.draftId && db?.deleteEmailDraftById?.(payload.draftId)) {
        db?.markActionUndone?.(entry.id, `Rascunho de e-mail #${payload.draftId} removido`);
        return { ok: true, reply: `Desfeito: removi o rascunho de e-mail "${payload.subject || ""}".` };
      }
      return { ok: false, reply: "O rascunho de e-mail já não existe para ser desfeito." };
    }

    case "file_create": {
      const target = String(payload.filePath || "").trim();
      if (target && fs.existsSync(target) && path.extname(target).toLowerCase() === ".txt") {
        try {
          fs.unlinkSync(target);
          db?.markActionUndone?.(entry.id, `Arquivo removido: ${path.basename(target)}`);
          return { ok: true, reply: `Desfeito: removi o arquivo "${path.basename(target)}".` };
        } catch (err) {
          return { ok: false, reply: `Não consegui remover o arquivo: ${err.message}` };
        }
      }
      return { ok: false, reply: "O arquivo não existe mais ou não pode ser removido automaticamente." };
    }

    case "media_collector_cleanup": {
      const files = Array.isArray(payload.files) ? payload.files : [];
      const folderPath = String(payload.folderPath || "").trim();
      let removed = 0;
      for (const f of files) {
        try {
          if (f && fs.existsSync(f)) {
            fs.unlinkSync(f);
            removed += 1;
          }
        } catch {
          // ignore individual file errors
        }
      }
      if (payload.createdFolder && folderPath && fs.existsSync(folderPath)) {
        try {
          const remaining = fs.readdirSync(folderPath);
          if (remaining.length === 0) {
            fs.rmdirSync(folderPath);
          }
        } catch {
          // keep non-empty folder
        }
      }
      db?.markActionUndone?.(entry.id, `Removidos ${removed} arquivo(s) e pasta criada`);
      return {
        ok: true,
        reply: `Desfeito: removi ${removed} foto(s) baixada(s)${payload.createdFolder ? ` e a pasta "${path.basename(folderPath)}"` : ""}.`,
      };
    }

    default:
      return { ok: false, reply: `Tipo de desfazer não suportado: ${entry.undo_type}.` };
  }
}
