/**
 * Shared HTTP 429 / 503 retry helper with Retry-After support and exponential backoff.
 */

export function parseRetryAfterMs(headers, { maxWaitMs = 5000 } = {}) {
  if (!headers) return null;
  const raw =
    typeof headers.get === "function"
      ? headers.get("retry-after")
      : headers["retry-after"] ?? headers["Retry-After"];
  if (!raw) return null;

  const trimmed = String(raw).trim();
  const numericSec = Number(trimmed);
  if (Number.isFinite(numericSec) && numericSec >= 0) {
    return Math.min(maxWaitMs, Math.round(numericSec * 1000));
  }

  const parsedDate = Date.parse(trimmed);
  if (!Number.isNaN(parsedDate)) {
    const delta = parsedDate - Date.now();
    if (delta > 0) return Math.min(maxWaitMs, delta);
    return 0;
  }
  return null;
}

export function computeBackoffMs(attempt, { baseDelayMs = 600, maxWaitMs = 5000, headers = null } = {}) {
  const fromHeader = parseRetryAfterMs(headers, { maxWaitMs });
  if (fromHeader !== null && fromHeader > 0) {
    return fromHeader;
  }
  const exp = baseDelayMs * Math.pow(2, Math.max(0, attempt));
  return Math.min(maxWaitMs, Math.round(exp));
}

export function buildRateLimitUserMessage(retryAfterSec = null) {
  if (Number.isFinite(retryAfterSec) && retryAfterSec > 0) {
    const secs = Math.max(1, Math.ceil(retryAfterSec));
    return `Atingi o limite temporário da API do Gemini (erro 429). Aguarde cerca de ${secs} segundos e tente novamente, ou use comandos locais.`;
  }
  return "Atingi o limite temporário da API do Gemini (erro 429). Aguarde alguns segundos e tente novamente, ou use comandos locais.";
}

const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Executes a fetch call with bounded retry+backoff on HTTP 429 (and optional 503).
 */
export async function executeWithRateLimitRetry(
  doRequest,
  {
    maxRetries = 2,
    baseDelayMs = 600,
    maxWaitMs = 4000,
    retryStatuses = [429, 503],
    sleepFn = defaultSleep,
    onRetry = null,
  } = {}
) {
  let response = null;
  let attempts = 0;
  let lastWaitMs = 0;

  for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
    attempts += 1;
    response = await doRequest(attempt);
    if (!response || !retryStatuses.includes(response.status)) {
      return { response, attempts, rateLimited: false, lastWaitMs };
    }
    if (attempt < maxRetries) {
      const waitMs = computeBackoffMs(attempt, {
        baseDelayMs,
        maxWaitMs,
        headers: response.headers,
      });
      lastWaitMs = waitMs;
      if (typeof onRetry === "function") {
        onRetry({ attempt: attempt + 1, status: response.status, waitMs });
      }
      if (waitMs > 0) {
        await sleepFn(waitMs);
      }
    }
  }

  return {
    response,
    attempts,
    rateLimited: Boolean(response && response.status === 429),
    lastWaitMs,
  };
}
