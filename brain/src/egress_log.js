import fs from "node:fs";
import path from "node:path";

/**
 * Appends every outbound network request to a human-readable JSONL log.
 */
export class EgressLogger {
  constructor(logPath, { maxBytes = 256 * 1024 } = {}) {
    this.logPath = path.resolve(logPath);
    this.maxBytes = maxBytes;
    fs.mkdirSync(path.dirname(this.logPath), { recursive: true });
  }

  log({ destination, category, byteCount = 0, summary = "", authorizedByVoice = false }) {
    const entry = {
      timestamp: new Date().toISOString(),
      destination,
      category,
      byteCount,
      summary,
      authorizedByVoice: Boolean(authorizedByVoice),
    };
    fs.appendFileSync(this.logPath, `${JSON.stringify(entry)}\n`, "utf8");
    this._trimIfNeeded();
    return entry;
  }

  _trimIfNeeded() {
    try {
      if (!this.maxBytes || !fs.existsSync(this.logPath)) return;
      const stat = fs.statSync(this.logPath);
      if (stat.size <= this.maxBytes) return;
      const lines = fs.readFileSync(this.logPath, "utf8").trim().split(/\r?\n/).filter(Boolean);
      const keep = lines.slice(Math.floor(lines.length / 2));
      fs.writeFileSync(this.logPath, keep.length ? `${keep.join("\n")}\n` : "", "utf8");
    } catch {
      // Non-fatal
    }
  }

  readRecent(limit = 50) {
    if (!fs.existsSync(this.logPath)) return [];
    const lines = fs.readFileSync(this.logPath, "utf8").trim().split(/\r?\n/).filter(Boolean);
    return lines.slice(-limit).map((l) => JSON.parse(l));
  }
}
