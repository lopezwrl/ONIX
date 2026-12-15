/**
 * Technical Codebase Repo-Map Builder (inspired by Repomix --compress & Aider Repo-Map):
 * Extracts compact structural signatures (classes, functions, exports) without reading
 * full file bodies or bloating token budgets.
 */

import fs from "node:fs";
import path from "node:path";

const IGNORED_DIRS = new Set([
  ".git",
  "node_modules",
  ".venv",
  "venv",
  "__pycache__",
  "dist",
  "build",
  "models",
  "data",
  "logs",
  ".pytest_cache",
]);

const CODE_EXTS = new Set([".js", ".mjs", ".ts", ".tsx", ".py"]);

const SYMBOL_PATTERNS = [
  /^\s*export\s+(?:async\s+)?function\s+([A-Za-z0-9_]+)/,
  /^\s*export\s+class\s+([A-Za-z0-9_]+)/,
  /^\s*(?:async\s+)?def\s+([A-Za-z0-9_]+)\s*\(/,
  /^\s*class\s+([A-Za-z0-9_]+)/,
];

function extractFileSymbols(filePath, maxLines = 180) {
  try {
    const raw = fs.readFileSync(filePath, "utf8");
    const lines = raw.split(/\r?\n/, maxLines);
    const symbols = [];
    for (const line of lines) {
      for (const re of SYMBOL_PATTERNS) {
        const m = line.match(re);
        if (m && m[1] && !m[1].startsWith("_")) {
          symbols.push(m[1]);
          break;
        }
      }
      if (symbols.length >= 10) break;
    }
    return [...new Set(symbols)];
  } catch {
    return [];
  }
}

function collectCodeFiles(rootDir, maxFiles = 70) {
  const results = [];
  const stack = [rootDir];
  while (stack.length && results.length < maxFiles) {
    const current = stack.pop();
    let entries = [];
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (entry.name.startsWith(".")) continue;
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) {
        if (!IGNORED_DIRS.has(entry.name)) {
          stack.push(full);
        }
      } else if (entry.isFile() && CODE_EXTS.has(path.extname(entry.name).toLowerCase())) {
        results.push(full);
        if (results.length >= maxFiles) break;
      }
    }
  }
  return results;
}

export function buildRepoMap(rootDir, { query = "", maxFiles = 70, maxEntries = 12 } = {}) {
  const absRoot = path.resolve(rootDir);
  if (!fs.existsSync(absRoot)) {
    return { projectName: path.basename(absRoot), totalFiles: 0, entries: [], summary: "Diretório não encontrado." };
  }

  let projectName = path.basename(absRoot);
  const pkgPath = path.join(absRoot, "package.json");
  if (fs.existsSync(pkgPath)) {
    try {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
      if (pkg?.name) projectName = String(pkg.name);
    } catch {}
  }

  const files = collectCodeFiles(absRoot, maxFiles);
  const normQuery = String(query || "").toLowerCase().trim();
  const entries = [];

  for (const full of files) {
    const rel = path.relative(absRoot, full).replace(/\\/g, "/");
    const symbols = extractFileSymbols(full);
    const haystack = `${rel} ${symbols.join(" ")}`.toLowerCase();
    const score = normQuery
      ? (haystack.includes(normQuery) ? 10 : 0) +
        normQuery.split(/\s+/).filter((t) => t.length >= 2 && haystack.includes(t)).length * 2
      : symbols.length;
    if (!normQuery || score > 0) {
      entries.push({ file: rel, symbols, score });
    }
  }

  entries.sort((a, b) => b.score - a.score || a.file.localeCompare(b.file));
  const top = entries.slice(0, maxEntries);
  const summaryLines = top.map((e) =>
    e.symbols.length ? `${e.file} (${e.symbols.slice(0, 4).join(", ")})` : e.file
  );

  return {
    projectName,
    totalFiles: files.length,
    entries: top,
    summary: summaryLines.join("; "),
  };
}
