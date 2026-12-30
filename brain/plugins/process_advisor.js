/**
 * Cross-platform Task Manager / Process Advisor plugin:
 * Inspects heavy background user apps not currently in foreground (Windows/macOS/Linux),
 * strictly protects OS, ONIX, terminal, and IDE processes, and ALWAYS asks explicit
 * owner confirmation before closing anything.
 */

import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export const PROTECTED_PROCESS_NAMES = new Set([
  // Windows core & shell
  "system",
  "idle",
  "registry",
  "memory compression",
  "smss",
  "csrss",
  "wininit",
  "winlogon",
  "services",
  "lsass",
  "svchost",
  "dwm",
  "explorer",
  "sihost",
  "taskhostw",
  "ctfmon",
  "fontdrvhost",
  "audiodg",
  "spoolsv",
  "runtimebroker",
  "searchhost",
  "searchindexer",
  "shellexperiencehost",
  "startmenuexperiencehost",
  "securityhealthservice",
  "securityhealthsystray",
  "msmpeng",
  "nissrv",
  "wuauclt",
  "tiworker",
  "trustedinstaller",
  "dllhost",
  "wmiprvse",
  // macOS & Linux core
  "systemd",
  "init",
  "launchd",
  "windowserver",
  "loginwindow",
  "finder",
  "dock",
  "xorg",
  "xwayland",
  "gnome-shell",
  "plasmashell",
  "pulseaudio",
  "pipewire",
  // Self-protection: never close ONIX itself
  "onix",
  "assistente",
]);

function normalizeProcName(name) {
  return String(name || "")
    .toLowerCase()
    .replace(/\.exe$/i, "")
    .trim();
}

export function isProtectedProcess(name, pid = null, foregroundPid = null) {
  const norm = normalizeProcName(name);
  if (!norm) return true;
  if (PROTECTED_PROCESS_NAMES.has(norm)) return true;
  if (pid !== null && (Number(pid) === process.pid || Number(pid) === process.ppid)) return true;
  if (pid !== null && foregroundPid !== null && Number(pid) === Number(foregroundPid)) return true;
  if (norm.includes("onix") || norm.includes("defender") || norm.includes("antivirus")) return true;
  return false;
}

export function filterUnusedHeavyCandidates(processes = [], { minRamMb = 150, foregroundPid = null, limit = 5 } = {}) {
  const grouped = new Map();
  const protectedKeys = new Set();

  for (const p of Array.isArray(processes) ? processes : []) {
    const pid = Number(p?.pid || 0);
    const name = String(p?.name || "").trim();
    const ramMb = Number(p?.ramMb || 0);
    if (!pid || !name || ramMb <= 0) continue;
    const key = normalizeProcName(name);
    if (isProtectedProcess(name, pid, foregroundPid)) {
      protectedKeys.add(key);
      continue;
    }

    const existing = grouped.get(key);
    if (!existing) {
      grouped.set(key, {
        name,
        pids: [pid],
        ramMb: Math.round(ramMb),
        title: String(p?.title || "").trim(),
      });
    } else {
      existing.pids.push(pid);
      existing.ramMb = Math.round(existing.ramMb + ramMb);
      if (!existing.title && p?.title) existing.title = String(p.title).trim();
    }
  }

  return [...grouped.entries()]
    .filter(([key, item]) => !protectedKeys.has(key) && item.ramMb >= minRamMb)
    .map(([, item]) => item)
    .sort((a, b) => b.ramMb - a.ramMb)
    .slice(0, Math.max(1, Number(limit) || 5));
}

export async function scanRunningProcesses() {
  if (process.platform === "win32") {
    const psScript = `
Add-Type @"
using System;
using System.Runtime.InteropServices;
public class FgWin {
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);
}
"@
$fgPid = 0
$hwnd = [FgWin]::GetForegroundWindow()
if ($hwnd -ne [IntPtr]::Zero) { [void][FgWin]::GetWindowThreadProcessId($hwnd, [ref]$fgPid) }
$procs = Get-Process | Where-Object { $_.WorkingSet64 -ge 80MB } | ForEach-Object {
  [PSCustomObject]@{
    pid = $_.Id
    name = $_.ProcessName
    ramMb = [math]::Round($_.WorkingSet64 / 1MB, 1)
    title = $_.MainWindowTitle
  }
}
[PSCustomObject]@{ foregroundPid = $fgPid; processes = @($procs) } | ConvertTo-Json -Depth 3 -Compress
`;
    try {
      const { stdout } = await execFileAsync(
        "powershell.exe",
        ["-NoProfile", "-Command", psScript],
        { shell: false, timeout: 5000, windowsHide: true }
      );
      const parsed = JSON.parse(stdout || "{}");
      return {
        foregroundPid: Number(parsed.foregroundPid || 0) || null,
        processes: Array.isArray(parsed.processes) ? parsed.processes : [],
      };
    } catch {
      return { foregroundPid: null, processes: [] };
    }
  }

  // macOS & Linux
  try {
    const { stdout } = await execFileAsync("ps", ["-eo", "pid,rss,comm"], {
      shell: false,
      timeout: 3000,
    });
    const lines = String(stdout || "").split(/\r?\n/).slice(1);
    const processes = [];
    for (const line of lines) {
      const m = line.trim().match(/^(\d+)\s+(\d+)\s+(.+)$/);
      if (!m) continue;
      const pid = Number(m[1]);
      const ramMb = Number((Number(m[2]) / 1024).toFixed(1));
      const name = m[3].split("/").pop().trim();
      if (ramMb >= 80) processes.push({ pid, name, ramMb, title: "" });
    }
    return { foregroundPid: null, processes };
  } catch {
    return { foregroundPid: null, processes: [] };
  }
}

export async function closeCandidateProcesses(candidates = [], { dryRun = false } = {}) {
  const closed = [];
  const skipped = [];

  for (const cand of Array.isArray(candidates) ? candidates : []) {
    if (!cand || isProtectedProcess(cand.name)) {
      skipped.push(cand?.name || "desconhecido");
      continue;
    }
    if (dryRun) {
      closed.push(cand.name);
      continue;
    }
    let okAny = false;
    for (const pid of Array.isArray(cand.pids) ? cand.pids : []) {
      const cleanPid = Number(pid);
      if (!Number.isInteger(cleanPid) || cleanPid <= 4 || cleanPid === process.pid || cleanPid === process.ppid) continue;
      try {
        if (process.platform === "win32") {
          await execFileAsync("taskkill.exe", ["/PID", String(cleanPid), "/T"], {
            shell: false,
            timeout: 3000,
            windowsHide: true,
          });
          okAny = true;
        } else {
          process.kill(cleanPid, "SIGTERM");
          okAny = true;
        }
      } catch {
        // Process already exited or requires elevation
      }
    }
    if (okAny) closed.push(cand.name);
    else skipped.push(cand.name);
  }
  return { closed, skipped };
}

export default {
  name: "process_advisor",
  description: "Analisa o Gerenciador de Tarefas para encontrar processos pesados não usados e pergunta antes de fechar.",
  risk: "low",
  parametersSchema: {
    type: "object",
    additionalProperties: false,
    properties: {
      minRamMb: { type: "number" },
    },
  },
  phrases: [
    "processos desnecessarios",
    "ver processos desnecessarios",
    "gerenciador de tarefas",
    "quais processos nao estou usando",
    "quais apps nao estou usando",
    "processos pesados",
    "liberar memoria ram",
    "fechar processos desnecessarios",
  ],
  async execute(args, ctx) {
    const scanner = ctx.processScannerFn || scanRunningProcesses;
    const minRamMb = Math.max(50, Number(args?.minRamMb || 150));
    const snap = await scanner();
    const candidates = filterUnusedHeavyCandidates(snap.processes, {
      minRamMb,
      foregroundPid: snap.foregroundPid,
      limit: 5,
    });

    if (!candidates.length) {
      return {
        status: "ok",
        candidates: [],
        reply: "Verifiquei o Gerenciador de Tarefas e não encontrei processos pesados desnecessários fora de uso agora.",
      };
    }

    const totalMb = candidates.reduce((acc, c) => acc + c.ramMb, 0);
    const listText = candidates.map((c) => `${c.name} (${c.ramMb} MB)`).join(", ");
    return {
      status: "ok",
      candidates,
      pendingProcessCleanup: candidates,
      reply: `No Gerenciador de Tarefas, encontrei ${candidates.length} processo(s) pesados que você não está usando agora: ${listText} (~${totalMb} MB). Posso fechar esses processos? Diga sim para fechar ou não para manter abertos.`,
    };
  },
};
