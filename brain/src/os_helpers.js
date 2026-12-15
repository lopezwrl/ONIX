import { execFile as nodeExecFile } from "node:child_process";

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
