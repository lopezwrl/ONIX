/**
 * Local WhatsApp incoming call detector & safe UIA answer/decline controller.
 * Zero external dependencies; never reads chat messages; only inspects window titles
 * and invokes Accept/Decline buttons via Windows UI Automation (shell: false).
 */

import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

const CALL_TITLE_RE =
  /\b(chamada\s+de\s+voz|chamada\s+de\s+v[ií]deo|chamada\s+recebida|liga[cç][aã]o\s+recebida|incoming\s+(?:voice|video)?\s*call|voice\s+call|video\s+call)\b/i;

export function parseWhatsAppCallTitle(windowTitle) {
  const title = String(windowTitle || "").trim();
  if (!title) return null;
  const low = title.toLowerCase();
  if (!low.includes("whatsapp") && !CALL_TITLE_RE.test(title)) {
    return null;
  }
  if (!CALL_TITLE_RE.test(title)) {
    return null;
  }
  // Try to extract caller name (e.g. "Chamada de voz de Maria - WhatsApp" -> "Maria")
  const cleaned = title
    .replace(/\s*[-–|]\s*whatsapp.*$/i, "")
    .replace(/^(?:chamada\s+de\s+(?:voz|v[ií]deo)\s+(?:de|com)\s+|chamada\s+recebida\s+(?:de\s+)?|incoming\s+(?:voice|video)?\s*call\s*(?:from\s+)?)/i, "")
    .trim();
  const caller = cleaned && !CALL_TITLE_RE.test(cleaned) && cleaned.toLowerCase() !== "whatsapp" ? cleaned : "contato desconhecido";
  return { app: "whatsapp", caller, rawTitle: title };
}

async function listTopLevelWindowTitlesWin32() {
  const psScript =
    "Get-Process | Where-Object { $_.MainWindowTitle -ne '' } | Select-Object -ExpandProperty MainWindowTitle";
  try {
    const { stdout } = await execFileAsync(
      "powershell.exe",
      ["-NoProfile", "-Command", psScript],
      { shell: false, timeout: 2500, windowsHide: true }
    );
    return String(stdout || "")
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean);
  } catch {
    return [];
  }
}

export async function performWhatsAppCallAction(action, { dryRun = false } = {}) {
  const cleanAction = action === "answer" ? "answer" : "decline";
  if (dryRun) {
    return {
      ok: true,
      action: cleanAction,
      reply:
        cleanAction === "answer"
          ? "Chamada do WhatsApp atendida (modo simulação)."
          : "Chamada do WhatsApp recusada (modo simulação).",
    };
  }

  if (process.platform !== "win32") {
    return {
      ok: false,
      action: cleanAction,
      reply: "Automação de botão de chamada do WhatsApp está disponível apenas no Windows por enquanto.",
    };
  }

  const buttonPatterns =
    cleanAction === "answer"
      ? "@('aceitar','atender','accept','answer')"
      : "@('recusar','rejeitar','desligar','decline','reject','end call')";

  const psScript = `
Add-Type -AssemblyName UIAutomationClient
$root = [System.Windows.Automation.AutomationElement]::RootElement
$winCond = New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ControlTypeProperty, [System.Windows.Automation.ControlType]::Window)
$wins = $root.FindAll([System.Windows.Automation.TreeScope]::Children, $winCond)
$targets = ${buttonPatterns}
foreach ($w in $wins) {
  $name = [string]$w.Current.Name
  if ($name -match 'WhatsApp|Chamada|Call') {
    $btnCond = New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ControlTypeProperty, [System.Windows.Automation.ControlType]::Button)
    $btns = $w.FindAll([System.Windows.Automation.TreeScope]::Descendants, $btnCond)
    foreach ($b in $btns) {
      $bn = ([string]$b.Current.Name).ToLower()
      foreach ($t in $targets) {
        if ($bn -like "*$t*") {
          $inv = $b.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern)
          $inv.Invoke()
          Write-Output "OK:$bn"
          exit 0
        }
      }
    }
  }
}
Write-Output "NOT_FOUND"
`;

  try {
    const { stdout } = await execFileAsync(
      "powershell.exe",
      ["-NoProfile", "-Command", psScript],
      { shell: false, timeout: 4500, windowsHide: true }
    );
    const out = String(stdout || "").trim();
    if (out.startsWith("OK:")) {
      return {
        ok: true,
        action: cleanAction,
        reply:
          cleanAction === "answer"
            ? "Atendi a chamada do WhatsApp."
            : "Recusei a chamada do WhatsApp.",
      };
    }
    return {
      ok: false,
      action: cleanAction,
      reply: "Não encontrei uma janela de chamada ativa do WhatsApp na tela para clicar no botão.",
    };
  } catch {
    return {
      ok: false,
      action: cleanAction,
      reply: "Não consegui acionar a janela de chamada do WhatsApp agora.",
    };
  }
}

export class WhatsAppCallMonitor {
  constructor({
    pollIntervalMs = 3000,
    cooldownMs = 30_000,
    listTitlesFn = null,
    onIncomingCall = null,
  } = {}) {
    this.pollIntervalMs = Math.max(1000, Number(pollIntervalMs) || 3000);
    this.cooldownMs = Math.max(5000, Number(cooldownMs) || 30_000);
    this.listTitlesFn =
      typeof listTitlesFn === "function"
        ? listTitlesFn
        : process.platform === "win32"
        ? listTopLevelWindowTitlesWin32
        : async () => [];
    this.onIncomingCall = typeof onIncomingCall === "function" ? onIncomingCall : null;
    this._timer = null;
    this._running = false;
    this._lastCallKey = "";
    this._lastAlertAt = 0;
  }

  start() {
    if (this._running) return false;
    this._running = true;
    this._schedule();
    return true;
  }

  stop() {
    this._running = false;
    if (this._timer) {
      clearTimeout(this._timer);
      this._timer = null;
    }
  }

  _schedule() {
    if (!this._running) return;
    this._timer = setTimeout(() => {
      this.pollOnce().finally(() => {
        if (this._running) this._schedule();
      });
    }, this.pollIntervalMs);
  }

  async pollOnce(nowMs = Date.now()) {
    const titles = await this.listTitlesFn();
    for (const t of Array.isArray(titles) ? titles : []) {
      const call = parseWhatsAppCallTitle(t);
      if (!call) continue;
      const key = `${call.caller.toLowerCase()}|${call.rawTitle.toLowerCase()}`;
      if (key === this._lastCallKey && nowMs - this._lastAlertAt < this.cooldownMs) {
        return null;
      }
      this._lastCallKey = key;
      this._lastAlertAt = nowMs;
      if (this.onIncomingCall) {
        this.onIncomingCall(call);
      }
      return call;
    }
    return null;
  }
}
