import { execFile as nodeExecFile, spawn } from "node:child_process";
import path from "node:path";

const PROTECTED_RE =
  /\b(onix|ônix|assistente|assistente-voz|python|pythonw|python3[\d.]*|node|nodejs|windowsterminal|cmd|powershell|pwsh|explorer|code|terminal|iterm2)\b/i;

export function getExecFile(ctx) {
  return typeof ctx?.execFile === "function" ? ctx.execFile : nodeExecFile;
}

export function getPlatform(ctx) {
  return ctx?.platform || process.platform;
}

export function isProtectedTarget(text) {
  return PROTECTED_RE.test(String(text || ""));
}

export function execFileSafe(cmd, args = [], opts = {}, execFn = nodeExecFile) {
  return new Promise((resolve) => {
    execFn(cmd, args, { ...opts, shell: false }, (err, stdout, stderr) => {
      if (!err) {
        resolve({
          ok: true,
          missing: false,
          stdout: String(stdout || "").trim(),
          stderr: String(stderr || "").trim(),
          error: null,
        });
        return;
      }
      resolve({
        ok: false,
        missing: err.code === "ENOENT",
        stdout: String(stdout || err.stdout || "").trim(),
        stderr: String(stderr || err.stderr || err.message || "").trim(),
        error: err,
      });
    });
  });
}

export async function tryExecChain(candidates, execFn = nodeExecFile) {
  let allMissing = true;
  let lastResult = { ok: false, missing: true, stdout: "", stderr: "" };
  for (const item of candidates) {
    const res = await execFileSafe(item.cmd, item.args || [], item.opts || {}, execFn);
    if (res.ok) {
      return { ...res, cmd: item.cmd };
    }
    if (!res.missing) {
      allMissing = false;
    }
    lastResult = res;
  }
  return { ...lastResult, allMissing };
}

export function openUrlInBrowser(url, ctx = {}, execFn = nodeExecFile) {
  const safeUrl = String(url || "").trim();
  if (!safeUrl.startsWith("https://")) {
    return false;
  }
  const profile = ctx?.systemProfile || {};
  const installedList = Object.values(profile.installedBrowsers || {}).filter(Boolean);
  const browserPath = profile.defaultBrowserPath || installedList[0] || null;
  const isFirefox = Boolean(browserPath && /firefox/i.test(path.basename(browserPath)));
  const newWinFlag = isFirefox ? "-new-window" : "--new-window";

  if (ctx?.reuseTab && getPlatform(ctx) === "win32") {
    const titleHint = String(ctx?.reuseTitleHint || "").replace(/[^a-zA-Z0-9À-ÿ _|-]/g, "").trim();
    const safeEscapedUrl = safeUrl.replace(/'/g, "''");
    const safeExe = browserPath ? path.basename(browserPath, ".exe").replace(/[^a-zA-Z0-9_-]/g, "") : "brave";
    const ps =
      `$procs = Get-Process -Name '${safeExe}','brave','chrome','msedge' -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowHandle -ne 0 }; ` +
      `$target = $procs | Where-Object { '${titleHint}' -eq '' -or $_.MainWindowTitle -match '${titleHint}' } | Select-Object -First 1; ` +
      `if ($target) { ` +
      `  $w = New-Object -ComObject WScript.Shell; ` +
      `  if ($w.AppActivate($target.Id)) { ` +
      `    Set-Clipboard -Value '${safeEscapedUrl}'; ` +
      `    Start-Sleep -Milliseconds 90; ` +
      `    $w.SendKeys('^l'); ` +
      `    Start-Sleep -Milliseconds 60; ` +
      `    $w.SendKeys('^v'); ` +
      `    Start-Sleep -Milliseconds 50; ` +
      `    $w.SendKeys('{ENTER}'); ` +
      `    Write-Output 'REUSED'; exit 0 ` +
      `  } ` +
      `}; ` +
      `Start-Process '${safeEscapedUrl}'`;
    execFn(
      "powershell.exe",
      ["-NoProfile", "-WindowStyle", "Hidden", "-Command", ps],
      { shell: false, windowsHide: true },
      () => {}
    );
    return true;
  }

  const keepFocus = ctx?.background || ctx?.config?.ui?.keep_focus_on_browser_open !== false;
  const wantsDedicatedWindow = Boolean(ctx?.newWindow || keepFocus);
  const browserArgs = wantsDedicatedWindow ? [newWinFlag, safeUrl] : [safeUrl];

  if (keepFocus && getPlatform(ctx) === "win32") {
    const safeEscapedUrl = safeUrl.replace(/'/g, "''");
    const launchCmd = browserPath
      ? `Start-Process -FilePath '${browserPath.replace(/'/g, "''")}' -ArgumentList '${newWinFlag}','${safeEscapedUrl}' -WindowStyle Minimized`
      : `Start-Process -FilePath '${safeEscapedUrl}' -WindowStyle Minimized`;
    const ps = `
Add-Type @"
using System;
using System.Runtime.InteropServices;
public class WinFocusKeep {
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
}
"@
$prev = [WinFocusKeep]::GetForegroundWindow()
${launchCmd}
Start-Sleep -Milliseconds 250
if ($prev -ne [IntPtr]::Zero) { [void][WinFocusKeep]::SetForegroundWindow($prev) }
`;
    execFn(
      "powershell.exe",
      ["-NoProfile", "-WindowStyle", "Hidden", "-Command", ps],
      { shell: false, windowsHide: true },
      () => {}
    );
    return true;
  }

  if (browserPath) {
    if (execFn === nodeExecFile) {
      const child = spawn(browserPath, browserArgs, { detached: true, stdio: "ignore", shell: false, windowsHide: false });
      child.unref();
    } else {
      execFn(browserPath, browserArgs, { shell: false, windowsHide: false }, () => {});
    }
    return true;
  }
  if (getPlatform(ctx) === "win32") {
    execFn(
      "powershell.exe",
      ["-NoProfile", "-WindowStyle", "Hidden", "-Command", `Start-Process '${safeUrl.replace(/'/g, "''")}'`],
      { shell: false, windowsHide: true },
      () => {}
    );
    return true;
  }
  const opener = getPlatform(ctx) === "darwin" ? "open" : "xdg-open";
  execFn(opener, [safeUrl], { shell: false }, () => {});
  return true;
}
