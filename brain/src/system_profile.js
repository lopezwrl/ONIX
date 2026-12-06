import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

const BROWSER_CANDIDATES = {
  brave: [
    "C:\\Program Files\\BraveSoftware\\Brave-Browser\\Application\\brave.exe",
    "C:\\Program Files (x86)\\BraveSoftware\\Brave-Browser\\Application\\brave.exe",
    path.join(os.homedir(), "AppData", "Local", "BraveSoftware", "Brave-Browser", "Application", "brave.exe"),
  ],
  chrome: [
    "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
    "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
    path.join(os.homedir(), "AppData", "Local", "Google", "Chrome", "Application", "chrome.exe"),
  ],
  edge: [
    "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
    "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
  ],
  firefox: [
    "C:\\Program Files\\Mozilla Firefox\\firefox.exe",
    "C:\\Program Files (x86)\\Mozilla Firefox\\firefox.exe",
  ],
};

function findFirstExisting(paths) {
  return paths.find((p) => fs.existsSync(p)) || null;
}

/**
 * Inspects the local Windows machine on startup to learn the user's
 * real default browser (e.g. Brave) and installed browsers.
 */
export async function detectSystemProfile() {
  const installedBrowsers = {};
  for (const [name, paths] of Object.entries(BROWSER_CANDIDATES)) {
    const found = findFirstExisting(paths);
    if (found) installedBrowsers[name] = found;
  }

  let defaultBrowser = null;
  if (process.platform === "win32") {
    try {
      const { stdout } = await execFileAsync(
        "reg.exe",
        [
          "query",
          "HKCU\\Software\\Microsoft\\Windows\\Shell\\Associations\\UrlAssociations\\https\\UserChoice",
          "/v",
          "ProgId",
        ],
        { shell: false, timeout: 3000 }
      );
      const low = stdout.toLowerCase();
      if (low.includes("brave")) defaultBrowser = "brave";
      else if (low.includes("chrome")) defaultBrowser = "chrome";
      else if (low.includes("msedge")) defaultBrowser = "edge";
      else if (low.includes("firefox")) defaultBrowser = "firefox";
    } catch {}
  }

  if (!defaultBrowser && installedBrowsers.brave) {
    defaultBrowser = "brave";
  }

  return {
    os: process.platform,
    hostname: os.hostname(),
    defaultBrowser,
    defaultBrowserPath: defaultBrowser ? installedBrowsers[defaultBrowser] || null : null,
    installedBrowsers,
  };
}
