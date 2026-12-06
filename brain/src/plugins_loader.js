import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { normalizeText } from "./security.js";

const VALID_RISKS = new Set(["low", "medium", "high"]);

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

/**
 * Matches normalized transcript against registered plugin phrases (longest match wins).
 */
export function matchPluginByPhrase(transcript, pluginRegistry) {
  const norm = normalizeText(transcript);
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
  return best;
}
