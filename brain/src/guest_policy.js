/**
 * Guest mode policy: unrecognized speakers only get safe, public capabilities
 * with zero access to personal memory, e-mail, calendar, files, or OS/app actions.
 */

export const GUEST_ALLOWED_PLUGINS = new Set([
  "answer",
  "clock",
  "calculator",
  "weather",
  "timer",
  "identity",
  "companion_knowledge",
]);

const PRIVATE_COMPANION_MODES = new Set(["study_add", "study_review", "study_done"]);

const MEMORY_KEYWORDS =
  /\b(lembra\s+disso|lembre\s+disso|lembra\s+que|o\s+que\s+voce\s+sabe\s+sobre\s+mim|minhas?\s+memorias?|esquece\s+isso|esqueca\s+isso|esquece\s+que|anotar|minhas?\s+notas?|historico)\b/;
const EMAIL_KEYWORDS =
  /\b(e-?mail|gmail|outlook|caixa\s+de\s+entrada|mensagens?\s+nao\s+lidas?|enviar\s+e-?mail)\b/;
const FILE_KEYWORDS =
  /\b(arquivo|arquivos|pasta|pastas|documento|documentos|area\s+de\s+trabalho|desktop|downloads|projeto|projetos|repositorio|github|terminal)\b/;
const CALENDAR_KEYWORDS =
  /\b(minha\s+agenda|meus?\s+compromissos?|google\s+agenda|marcar\s+compromisso|agendar)\b/;
const MCP_KEYWORDS = /\b(mcp|servidores?\s+mcp|ferramentas?\s+mcp)\b/;

export function isPluginAllowedForGuest(pluginName, args = {}) {
  const name = String(pluginName || "").trim();
  if (!GUEST_ALLOWED_PLUGINS.has(name)) {
    return false;
  }
  if (name === "companion_knowledge") {
    const mode = String(args?.mode || "").toLowerCase().trim();
    if (PRIVATE_COMPANION_MODES.has(mode)) {
      return false;
    }
  }
  return true;
}

export function detectGuestBlockedDomain(normalizedTranscript) {
  const text = String(normalizedTranscript || "");
  if (MEMORY_KEYWORDS.test(text)) return "memory";
  if (EMAIL_KEYWORDS.test(text)) return "email";
  if (FILE_KEYWORDS.test(text)) return "files";
  if (CALENDAR_KEYWORDS.test(text)) return "calendar";
  if (MCP_KEYWORDS.test(text)) return "mcp";
  return "";
}

export function buildGuestBlockedReply(domainOrPlugin = "") {
  const tag = String(domainOrPlugin || "").toLowerCase();
  if (tag === "memory" || tag === "personal_memory" || tag === "notes" || tag === "workspace_memory" || tag.startsWith("history")) {
    return "Modo visitante ativo: não posso acessar ou alterar memórias pessoais sem reconhecer o dono.";
  }
  if (tag === "email" || tag.includes("email")) {
    return "Modo visitante ativo: o acesso a e-mails é restrito ao dono.";
  }
  if (tag === "files" || tag === "desktop_file" || tag === "open_folder" || tag === "project_create" || tag === "repo_context") {
    return "Modo visitante ativo: o acesso a arquivos, pastas e projetos é restrito ao dono.";
  }
  if (tag === "calendar" || tag === "briefing") {
    return "Modo visitante ativo: a agenda e o resumo pessoal são restritos ao dono.";
  }
  if (tag === "mcp") {
    return "Modo visitante ativo: ferramentas MCP são restritas ao dono.";
  }
  return "Modo visitante ativo: apenas o dono pode acessar memória, e-mail, arquivos ou ações do sistema. Posso ajudar com horas, cálculos, clima ou perguntas gerais.";
}

export function filterPluginRegistryForGuest(pluginRegistry) {
  const filtered = new Map();
  if (!pluginRegistry || typeof pluginRegistry.entries !== "function") return filtered;
  for (const [name, plugin] of pluginRegistry.entries()) {
    if (GUEST_ALLOWED_PLUGINS.has(name) && plugin?.risk === "low") {
      filtered.set(name, plugin);
    }
  }
  return filtered;
}
