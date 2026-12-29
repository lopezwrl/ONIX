import { normalizeText } from "./security.js";
import { stripWakePrefix } from "./plugins_loader.js";

export const CLARIFICATION_TTL_MS = 2 * 60 * 1000;

/**
 * Detects underspecified commands where essential information is missing
 * so Ônix asks a short clarifying question instead of guessing.
 */
export function detectMissingInformation(rawTranscript) {
  const norm = stripWakePrefix(rawTranscript);
  if (!norm) return null;

  // 1. Timer/alarm without duration
  if (
    /^(?:marcar|colocar|coloca|criar|cria|ativar|ativa|definir|define|programar|programa|iniciar|inicia)\s+(?:um\s+)?(?:timer|temporizador|alarme|despertador)$/.test(
      norm
    )
  ) {
    return {
      intent: "timer",
      originalText: rawTranscript,
      question: "Para quanto tempo você quer marcar o timer?",
      combine: (answer) => `marcar timer de ${answer}`,
    };
  }

  // 2. Calendar appointment without title/date/time
  if (
    /^(?:marcar|marca|agendar|agenda|criar|cria|adicionar|adiciona)\s+(?:um\s+)?(?:compromisso|evento|reuniao|lembrete)(?:\s+na\s+agenda)?$/.test(
      norm
    )
  ) {
    return {
      intent: "calendar_create",
      originalText: rawTranscript,
      question: "Qual é o nome do compromisso e para qual dia e horário você quer marcar?",
      combine: (answer) => `marcar compromisso ${answer}`,
    };
  }

  // 3. Send e-mail without recipient or content
  if (
    /^(?:enviar|envia|mandar|manda|escrever|escreve)\s+(?:um\s+)?e?-?mail$/.test(norm)
  ) {
    return {
      intent: "email_send",
      originalText: rawTranscript,
      question: "Para quem devo enviar o e-mail e qual é o assunto ou mensagem?",
      combine: (answer) => `enviar email ${answer}`,
    };
  }

  // 4. Send message without recipient/content
  if (
    /^(?:enviar|envia|mandar|manda)\s+(?:uma\s+)?mensagem(?:\s+no\s+whatsapp)?$/.test(norm)
  ) {
    return {
      intent: "whatsapp_message",
      originalText: rawTranscript,
      question: "Para quem você quer mandar a mensagem e o que devo escrever?",
      combine: (answer) => `mandar mensagem no whatsapp ${answer}`,
    };
  }

  // 5. Note without content
  if (/^(?:anotar|anota|anote|salvar\s+nota|nova\s+nota)$/.test(norm)) {
    return {
      intent: "notes_add",
      originalText: rawTranscript,
      question: "O que você quer que eu anote?",
      combine: (answer) => `anotar que ${answer}`,
    };
  }

  return null;
}

export function isClarificationCancel(rawTranscript) {
  const norm = normalizeText(rawTranscript);
  return /^(cancelar|cancela|deixa|deixa pra la|nao precisa|esquece|nada|parar)$/.test(norm);
}
