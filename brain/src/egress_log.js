import fs from "node:fs";
import path from "node:path";

/**
 * Appends every outbound network request to a human-readable JSONL log.
 */
export class EgressLogger {
  constructor(logPath) {
    this.logPath = path.resolve(logPath);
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
    return entry;
  }

  readRecent(limit = 50) {
    if (!fs.existsSync(this.logPath)) return [];
    const lines = fs.readFileSync(this.logPath, "utf8").trim().split(/\r?\n/).filter(Boolean);
    return lines.slice(-limit).map((l) => JSON.parse(l));
  }
}
