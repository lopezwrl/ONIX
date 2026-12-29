/**
 * Autonomy policy mirroring python/security/guardrails.py:
 * Four levels: 'livre', 'avisa', 'confirma', 'nunca'.
 * Never allows weakening forbidden actions or medium/high risk plugins.
 */

export const AUTONOMY_LEVELS = Object.freeze(["livre", "avisa", "confirma", "nunca"]);

const STRICTNESS = Object.freeze({
  livre: 0,
  avisa: 1,
  confirma: 2,
  nunca: 3,
});

const ALWAYS_FORBIDDEN_ACTIONS = new Set([
  "run_shell",
  "shell",
  "bash",
  "powershell",
  "pwsh",
  "cmd",
  "eval",
  "exec",
]);

function minLevelForRisk(risk) {
  if (risk === "forbidden") return "nunca";
  if (risk === "high" || risk === "medium") return "confirma";
  return "livre";
}

export class AutonomyPolicy {
  constructor(config = {}) {
    const cfg = config?.autonomy || {};
    this.defaultSafe = AUTONOMY_LEVELS.includes(cfg.default_safe) ? cfg.default_safe : "livre";
    this.overrides = new Map();
    const actions = cfg.actions && typeof cfg.actions === "object" ? cfg.actions : {};
    for (const [name, level] of Object.entries(actions)) {
      const cleanName = String(name || "").trim().toLowerCase();
      const cleanLevel = String(level || "").trim().toLowerCase();
      if (cleanName && AUTONOMY_LEVELS.includes(cleanLevel)) {
        this.overrides.set(cleanName, cleanLevel);
      }
    }
  }

  resolve(pluginName, risk = "low") {
    const cleanName = String(pluginName || "").trim().toLowerCase();
    if (!cleanName || ALWAYS_FORBIDDEN_ACTIONS.has(cleanName) || risk === "forbidden") {
      return "nunca";
    }
    const minLevel = minLevelForRisk(risk);
    const configured = this.overrides.get(cleanName) || (risk === "low" ? this.defaultSafe : minLevel);
    if (STRICTNESS[configured] < STRICTNESS[minLevel]) {
      return minLevel;
    }
    return configured;
  }

  setLevel(pluginName, level, risk = "low") {
    const cleanName = String(pluginName || "").trim().toLowerCase();
    const cleanLevel = String(level || "").trim().toLowerCase();
    if (!cleanName) {
      return { ok: false, reason: "Nome da ação inválido." };
    }
    if (!AUTONOMY_LEVELS.includes(cleanLevel)) {
      return {
        ok: false,
        reason: `Nível inválido '${level}'. Use: livre, avisa, confirma ou nunca.`,
      };
    }
    const effectiveRisk = ALWAYS_FORBIDDEN_ACTIONS.has(cleanName) ? "forbidden" : risk;
    const minLevel = minLevelForRisk(effectiveRisk);
    if (STRICTNESS[cleanLevel] < STRICTNESS[minLevel]) {
      return {
        ok: false,
        reason: `Não é permitido enfraquecer '${cleanName}' para '${cleanLevel}' (mínimo seguro: '${minLevel}').`,
      };
    }
    this.overrides.set(cleanName, cleanLevel);
    return { ok: true, actionName: cleanName, level: cleanLevel };
  }

  snapshot() {
    return {
      defaultSafe: this.defaultSafe,
      overrides: Object.fromEntries(this.overrides.entries()),
    };
  }
}
