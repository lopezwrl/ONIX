import { execFile as nodeExecFile } from "node:child_process";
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
  const browserPath = profile.defaultBrowserPath || profile.installedBrowsers?.brave;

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

  if (browserPath) {
    execFn(browserPath, [safeUrl], { shell: false, windowsHide: false }, () => {});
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
  return false;
}
