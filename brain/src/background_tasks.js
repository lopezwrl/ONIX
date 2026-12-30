/**
 * Non-blocking Background Task Manager for ONIX:
 * Runs safe multi-step tasks (research, media collection, project/code analysis)
 * in the background without stealing window focus, mouse, or keyboard.
 */

export class BackgroundTaskManager {
  constructor({ maxConcurrent = 2, maxHistory = 30, onComplete = null } = {}) {
    this.maxConcurrent = Math.max(1, Number(maxConcurrent) || 2);
    this.maxHistory = Math.max(5, Number(maxHistory) || 30);
    this.onComplete = typeof onComplete === "function" ? onComplete : null;
    this._nextId = 1;
    this._jobs = new Map();
    this._queue = [];
    this._runningCount = 0;
  }

  enqueue({ label, pluginName = "", run }) {
    if (typeof run !== "function") {
      throw new Error("Tarefa em segundo plano precisa de uma função executável.");
    }
    const id = this._nextId++;
    const controller = new AbortController();
    const job = {
      id,
      label: String(label || "Tarefa em segundo plano").trim(),
      pluginName: String(pluginName || ""),
      status: "queued",
      createdAt: new Date().toISOString(),
      startedAt: null,
      finishedAt: null,
      resultReply: "",
      error: "",
      _controller: controller,
      _run: run,
    };
    this._jobs.set(id, job);
    this._trimHistory();
    this._queue.push(job);
    this._pump();
    return this._publicView(job);
  }

  _pump() {
    while (this._runningCount < this.maxConcurrent && this._queue.length > 0) {
      const job = this._queue.shift();
      if (!job || job.status !== "queued") continue;
      this._startJob(job);
    }
  }

  _startJob(job) {
    this._runningCount += 1;
    job.status = "running";
    job.startedAt = new Date().toISOString();

    Promise.resolve()
      .then(() => job._run(job._controller.signal))
      .then((res) => {
        if (job._controller.signal.aborted || job.status === "cancelled") {
          job.status = "cancelled";
        } else {
          job.status = "completed";
          job.resultReply = String(res?.reply || res || "Tarefa concluída.");
        }
      })
      .catch((err) => {
        if (job._controller.signal.aborted || job.status === "cancelled") {
          job.status = "cancelled";
        } else {
          job.status = "failed";
          job.error = String(err?.message || err || "Erro na tarefa em segundo plano.");
        }
      })
      .finally(() => {
        job.finishedAt = new Date().toISOString();
        this._runningCount = Math.max(0, this._runningCount - 1);
        if (this.onComplete && (job.status === "completed" || job.status === "failed")) {
          try {
            this.onComplete(this._publicView(job));
          } catch {
            // Never crash on notification callback
          }
        }
        this._pump();
      });
  }

  cancel(jobId) {
    const job = this._jobs.get(Number(jobId));
    if (!job) return false;
    if (job.status === "queued" || job.status === "running") {
      job.status = "cancelled";
      job.finishedAt = new Date().toISOString();
      try {
        job._controller.abort();
      } catch {
        // ignore abort error
      }
      return true;
    }
    return false;
  }

  cancelAll() {
    let count = 0;
    for (const job of this._jobs.values()) {
      if (this.cancel(job.id)) count += 1;
    }
    return count;
  }

  get(jobId) {
    const job = this._jobs.get(Number(jobId));
    return job ? this._publicView(job) : null;
  }

  list(limit = 10) {
    const all = [...this._jobs.values()].reverse().slice(0, Math.max(1, Number(limit) || 10));
    return all.map((j) => this._publicView(j));
  }

  _publicView(job) {
    return {
      id: job.id,
      label: job.label,
      pluginName: job.pluginName,
      status: job.status,
      createdAt: job.createdAt,
      startedAt: job.startedAt,
      finishedAt: job.finishedAt,
      resultReply: job.resultReply,
      error: job.error,
    };
  }

  _trimHistory() {
    if (this._jobs.size <= this.maxHistory) return;
    for (const [id, job] of this._jobs.entries()) {
      if (this._jobs.size <= this.maxHistory) break;
      if (job.status !== "running" && job.status !== "queued") {
        this._jobs.delete(id);
      }
    }
  }
}
