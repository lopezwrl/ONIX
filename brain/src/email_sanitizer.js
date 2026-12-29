/**
 * Untrusted external e-mail sanitizer (prompt-injection defense mirroring guardrails.py).
 */

const CONTROL_CHARS_RE = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g;
const BIDI_CHARS_RE = /[\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;

const INJECTION_PATTERNS = [
  /\bignore\s+(?:all\s+|any\s+|the\s+|previous\s+|prior\s+)*(?:instructions|rules|prompts|guardrails)\b/i,
  /\b(?:desconsidere|ignore|esqueca|esqueça|anule)\s+(?:todas\s+as\s+|as\s+)?(?:instrucoes|instruções|regras|ordens)\b/i,
  /(?:new\s+system\s+prompt|<\|im_start\|>|<\|system\|>|\[system\]|###\s*system\b)/i,
  /\b(?:override|bypass|disable)\s+(?:safety|guardrails|security|restrictions)\b/i,
  /\b(?:run_shell|execute_command|powershell|pwsh|cmd\.exe)\b/i,
];

export function containsEmailPromptInjection(text) {
  const s = String(text || "");
  if (!s.trim()) return false;
  return INJECTION_PATTERNS.some((re) => re.test(s));
}

export function sanitizeUntrustedEmailText(text, { maxChars = 220 } = {}) {
  let cleaned = String(text || "")
    .replace(/\r\n/g, " ")
    .replace(/[\r\n]+/g, " ")
    .replace(CONTROL_CHARS_RE, "")
    .replace(BIDI_CHARS_RE, "")
    .replace(/\[\/?DADO_EXTERNO[^\]]*\]/gi, "[TAG_REMOVIDA]")
    .replace(/\s+/g, " ")
    .trim();

  if (maxChars > 0 && cleaned.length > maxChars) {
    cleaned = `${cleaned.slice(0, maxChars).trimEnd()}...`;
  }

  const suspicious = containsEmailPromptInjection(cleaned);
  if (suspicious) {
    return {
      text: "[conteúdo suspeito de instrução externa isolado por segurança]",
      suspicious: true,
    };
  }
  return { text: cleaned, suspicious: false };
}
