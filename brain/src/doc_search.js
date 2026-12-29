import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { sanitizeUntrustedEmailText } from "./email_sanitizer.js";
import { containsSensitiveSecret } from "./memory_retriever.js";
import { normalizeText } from "./security.js";

const DOC_STOPWORDS = new Set([
  "a", "o", "as", "os", "um", "uma", "de", "do", "da", "dos", "das",
  "em", "no", "na", "nos", "nas", "por", "para", "pra", "com", "sem",
  "sobre", "e", "ou", "que",
]);

function tokenizeSearchQuery(text) {
  const norm = normalizeText(text);
  if (!norm) return [];
  const raw = norm.split(/\s+/).filter((t) => t.length >= 2);
  const filtered = raw.filter((t) => !DOC_STOPWORDS.has(t));
  return [...new Set(filtered.length ? filtered : raw)];
}

const ALLOWED_EXTENSIONS = new Set([".txt", ".md", ".markdown", ".csv", ".json", ".log", ".rst"]);

const IGNORED_DIRS = new Set([
  ".git",
  ".svn",
  ".hg",
  "node_modules",
  ".venv",
  "venv",
  "__pycache__",
  "dist",
  "build",
  ".ssh",
  ".gnupg",
  ".aws",
  "appdata",
]);

const FORBIDDEN_FILENAME_RE =
  /(?:^\.env(?:\.|$)|secret|credential|private[_-]?key|id_rsa|token.*\.json$|\.(?:pem|key|enc|db|sqlite|sqlite3|pfx|p12)$)/i;

export function resolveAllowedDocumentDirs(config = {}) {
  const configured = [
    ...(Array.isArray(config?.security?.allowlisted_folders) ? config.security.allowlisted_folders : []),
    ...(Array.isArray(config?.documents?.search_dirs) ? config.documents.search_dirs : []),
  ]
    .map((d) => String(d || "").trim())
    .filter(Boolean)
    .map((d) => path.resolve(d));

  if (configured.length > 0) {
    return [...new Set(configured)].filter((d) => fs.existsSync(d));
  }

  const defaults = [
    path.join(os.homedir(), "Documents"),
    path.join(os.homedir(), "Documentos"),
    path.join(os.homedir(), "OneDrive", "Documents"),
    path.join(os.homedir(), "OneDrive", "Documentos"),
  ];
  return [...new Set(defaults.map((d) => path.resolve(d)))].filter((d) => fs.existsSync(d));
}

function isSensitiveFilename(fileName) {
  return FORBIDDEN_FILENAME_RE.test(String(fileName || ""));
}

function isInsideAnyRoot(targetPath, allowedRoots) {
  const resolved = path.resolve(targetPath);
  return allowedRoots.some((root) => {
    const r = path.resolve(root);
    return resolved === r || resolved.startsWith(`${r}${path.sep}`);
  });
}

function buildSnippet(content, queryTokens, maxChars = 160) {
  const clean = String(content || "").replace(/\s+/g, " ").trim();
  if (!clean) return "";
  const norm = normalizeText(clean);
  let hitIdx = -1;
  for (const tok of queryTokens) {
    const idx = norm.indexOf(tok);
    if (idx >= 0) {
      hitIdx = idx;
      break;
    }
  }
  const start = hitIdx > 40 ? hitIdx - 40 : 0;
  const rawSlice = clean.slice(start, start + maxChars);
  if (containsSensitiveSecret(rawSlice)) {
    return "[trecho omitido por conter padrão de segredo]";
  }
  const sanitized = sanitizeUntrustedEmailText(rawSlice, { maxChars });
  return sanitized.text;
}

/**
 * Searches local text documents strictly within allowed directories,
 * skipping hidden/secret files and sanitizing returned snippets.
 */
export function searchLocalDocuments(
  query,
  {
    searchDirs = [],
    maxFiles = 300,
    maxFileSizeBytes = 2 * 1024 * 1024,
    maxDepth = 4,
    maxResults = 5,
  } = {}
) {
  const normQuery = normalizeText(query);
  const queryTokens = tokenizeSearchQuery(query);
  if (!normQuery || !queryTokens.length) {
    return { matches: [], scannedFiles: 0, searchedDirs: searchDirs };
  }

  const roots = searchDirs.map((d) => path.resolve(d)).filter((d) => fs.existsSync(d));
  if (!roots.length) {
    return { matches: [], scannedFiles: 0, searchedDirs: [] };
  }

  let scannedFiles = 0;
  const matches = [];

  const walk = (dirPath, depth) => {
    if (depth > maxDepth || scannedFiles >= maxFiles) return;
    let entries;
    try {
      entries = fs.readdirSync(dirPath, { withFileTypes: true });
    } catch {
      return;
    }

    for (const entry of entries) {
      if (scannedFiles >= maxFiles) break;
      const name = entry.name;
      if (name.startsWith(".") || IGNORED_DIRS.has(name.toLowerCase())) continue;

      const fullPath = path.join(dirPath, name);
      if (!isInsideAnyRoot(fullPath, roots)) continue;

      if (entry.isDirectory()) {
        walk(fullPath, depth + 1);
        continue;
      }
      if (!entry.isFile()) continue;
      if (isSensitiveFilename(name)) continue;

      const ext = path.extname(name).toLowerCase();
      if (!ALLOWED_EXTENSIONS.has(ext)) continue;

      let stat;
      try {
        stat = fs.statSync(fullPath);
      } catch {
        continue;
      }
      if (stat.size <= 0 || stat.size > maxFileSizeBytes) continue;

      scannedFiles += 1;
      let rawText = "";
      try {
        rawText = fs.readFileSync(fullPath, "utf8");
      } catch {
        continue;
      }

      const normName = normalizeText(name);
      const normBody = normalizeText(rawText);
      let score = 0;
      let matchedTokens = 0;

      for (const tok of queryTokens) {
        if (normName.includes(tok)) {
          score += 2.5;
          matchedTokens += 1;
        } else if (normBody.includes(tok)) {
          score += 1.0;
          matchedTokens += 1;
        }
      }
      if (normBody.includes(normQuery) || normName.includes(normQuery)) {
        score += 2.0;
      }

      if (matchedTokens > 0) {
        matches.push({
          fileName: name,
          filePath: fullPath,
          score,
          snippet: buildSnippet(rawText, queryTokens),
        });
      }
    }
  };

  for (const root of roots) {
    walk(root, 0);
  }

  matches.sort((a, b) => b.score - a.score || a.fileName.localeCompare(b.fileName));
  return {
    matches: matches.slice(0, maxResults),
    scannedFiles,
    searchedDirs: roots,
  };
}
