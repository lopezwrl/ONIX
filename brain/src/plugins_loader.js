import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { normalizeText } from "./security.js";

const VALID_RISKS = new Set(["low", "medium", "high"]);

const PHONETIC_REPLACEMENTS = [
  [/^((?:oi|ol[aá]|ei|hey)[,\s]+)?(?:[ôo]nibus|onibus|[óo]nix|unix|f[ôo]nix|phonics|onex|[ôo]nis|onis)\b/i, "$1Ônix"],
  [/\b(g|ge|de|e|em)\s+(meio|maio|mail)\b/gi, "gmail"],
  [/\b(e-?mail|imeio|imeil)\b/gi, "email"],
  [/\b(guit[ie]?|git)\s+(rabe|rabi|hubi|hub)\b/gi, "github"],
  [/\b(iu|you|e\s+o)\s+tube\b/gi, "youtube"],
  [/\b(tique\s+toque|tic\s+toc|tik\s+tok)\b/gi, "tiktok"],
  [/\b(uatis\s+api|whats\s+up|zap\s+zap)\b/gi, "whatsapp"],
  [/\b(abrir|abre|fechar|fecha)\s+(?:o\s+)?(?:breivi|brav[ei]?)\b/gi, "$1 brave"],
  [/\btouca\b/gi, "toca"],
];

export function fixPhoneticStt(text) {
  let out = String(text || "");
  for (const [pattern, replacement] of PHONETIC_REPLACEMENTS) {
    out = out.replace(pattern, replacement);
  }
  return out;
}

function levenshtein(a, b) {
  const m = a.length;
  const n = b.length;
  if (m === 0) return n;
  if (n === 0) return m;
  const dp = Array.from({ length: m + 1 }, () => new Array(n + 1).fill(0));
  for (let i = 0; i <= m; i += 1) dp[i][0] = i;
  for (let j = 0; j <= n; j += 1) dp[0][j] = j;
  for (let i = 1; i <= m; i += 1) {
    for (let j = 1; j <= n; j += 1) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      dp[i][j] = Math.min(dp[i - 1][j] + 1, dp[i][j - 1] + 1, dp[i - 1][j - 1] + cost);
    }
  }
  return dp[m][n];
}

/**
 * Dynamically loads and validates all plugin modules from /brain/plugins.
 */
export async function loadPlugins(pluginsDir) {
  const registry = new Map();
  if (!fs.existsSync(pluginsDir)) return registry;

  const files = fs
    .readdirSync(pluginsDir)
    .filter((f) => f.endsWith(".js"))
    .sort();

  for (const file of files) {
    const fullPath = path.resolve(pluginsDir, file);
    const mod = await import(pathToFileURL(fullPath).href);
    const plugin = mod.default || mod;
    if (!plugin || typeof plugin.name !== "string" || typeof plugin.execute !== "function") {
      continue;
    }
    if (!VALID_RISKS.has(plugin.risk)) {
      throw new Error(`Plugin ${file} possui nível de risco inválido: ${plugin.risk}`);
    }
    if (!Array.isArray(plugin.phrases)) {
      plugin.phrases = [];
    }
    registry.set(plugin.name, plugin);
  }
  return registry;
}

export function stripWakePrefix(text) {
  const norm = normalizeText(text);
  const trimmed = norm
    .replace(/^(?:(?:oi|ola|ei|hey)\s+)?(?:onix|onic|onis|onex|onyx|phonics|fonix|unix|onibus|computador|assistente|chat)\b\s*/i, "")
    .trim();
  return trimmed || norm;
}

/**
 * Matches normalized transcript against registered plugin phrases:
 * 1) Exact substring match (longest wins)
 * 2) Fuzzy match for minor offline STT typos (similarity >= 0.78)
 */
export function matchPluginByPhrase(transcript, pluginRegistry) {
  const corrected = fixPhoneticStt(transcript);
  const norm = stripWakePrefix(corrected);
  if (!norm) return null;

  let best = null;
  let bestLen = 0;

  for (const plugin of pluginRegistry.values()) {
    for (const phrase of plugin.phrases) {
      const pNorm = normalizeText(phrase);
      if (pNorm && norm.includes(pNorm) && pNorm.length > bestLen) {
        best = { plugin, matchedPhrase: pNorm, transcript: norm };
        bestLen = pNorm.length;
      }
    }
  }
  if (best) return best;

  let bestSim = 0;
  for (const plugin of pluginRegistry.values()) {
    for (const phrase of plugin.phrases) {
      const pNorm = normalizeText(phrase);
      if (!pNorm || Math.abs(norm.length - pNorm.length) > 6) continue;
      const dist = levenshtein(norm, pNorm);
      const sim = 1 - dist / Math.max(norm.length, pNorm.length);
      if (sim >= 0.78 && sim > bestSim) {
        best = { plugin, matchedPhrase: pNorm, transcript: norm };
        bestSim = sim;
      }
    }
  }
  return best;
}
