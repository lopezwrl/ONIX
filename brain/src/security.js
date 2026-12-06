import crypto from "node:crypto";
import path from "node:path";

const CHALLENGE_WORDS = [
  "azul", "sete", "quarenta", "verde", "norte", "vento", "pedra", "oito", "prata", "sol",
];

export function normalizeText(text) {
  return String(text || "")
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[.,!?;:()"'«»]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function timingSafeTokenEqual(a, b) {
  if (!a || !b) return false;
  const bufA = Buffer.from(String(a), "utf8");
  const bufB = Buffer.from(String(b), "utf8");
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

export function generateChallengePhrase() {
  const picks = [];
  for (let i = 0; i < 3; i += 1) {
    const idx = crypto.randomInt(0, CHALLENGE_WORDS.length);
    picks.push(CHALLENGE_WORDS[idx]);
  }
  return picks.join(" ");
}

/**
 * Tracks failed voice / PIN verifications and enforces temporary lockouts.
 */
export class SecurityGuard {
  constructor({ maxFailures = 5, lockoutSeconds = 60, allowlistedProjectDirs = [] } = {}) {
    this.maxFailures = maxFailures;
    this.lockoutSeconds = lockoutSeconds;
    this.allowlistedProjectDirs = allowlistedProjectDirs.map((d) => path.resolve(d));
    this.failures = 0;
    this.lockedUntilMs = 0;
  }

  isLockedOut(nowMs = Date.now()) {
    if (this.lockedUntilMs > nowMs) {
      return {
        locked: true,
        remainingSeconds: Math.ceil((this.lockedUntilMs - nowMs) / 1000),
      };
    }
    if (this.lockedUntilMs !== 0 && nowMs >= this.lockedUntilMs) {
      this.lockedUntilMs = 0;
      this.failures = 0;
    }
    return { locked: false, remainingSeconds: 0 };
  }

  recordFailure(nowMs = Date.now()) {
    this.failures += 1;
    if (this.failures >= this.maxFailures) {
      this.lockedUntilMs = nowMs + this.lockoutSeconds * 1000;
      return true;
    }
    return false;
  }

  recordSuccess() {
    this.failures = 0;
    this.lockedUntilMs = 0;
  }

  isProjectDirAllowed(targetDir, fallbackRoot) {
    const resolved = path.resolve(targetDir || fallbackRoot);
    if (this.allowlistedProjectDirs.length === 0) {
      return resolved === path.resolve(fallbackRoot);
    }
    return this.allowlistedProjectDirs.some(
      (allowed) => resolved === allowed || resolved.startsWith(`${allowed}${path.sep}`)
    );
  }
}
