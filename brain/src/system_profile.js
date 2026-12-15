import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { normalizeText } from "./security.js";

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

function scanStartMenuShortcuts() {
  const apps = {};
  const roots = [
    path.join(process.env.ProgramData || "C:\\ProgramData", "Microsoft", "Windows", "Start Menu", "Programs"),
    path.join(process.env.APPDATA || path.join(os.homedir(), "AppData", "Roaming"), "Microsoft", "Windows", "Start Menu", "Programs"),
    path.join(os.homedir(), "Desktop"),
    path.join(process.env.PUBLIC || "C:\\Users\\Public", "Desktop"),
  ];

  const walk = (dir, depth = 0) => {
    if (depth > 3 || !fs.existsSync(dir)) return;
    let entries = [];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        walk(full, depth + 1);
      } else if (ent.isFile() && ent.name.toLowerCase().endsWith(".lnk")) {
        const rawName = ent.name.slice(0, -4);
        const key = normalizeText(rawName).replace(/\s+/g, " ").trim();
        if (key && !key.includes("uninstall") && !key.includes("desinstalar") && !apps[key]) {
          apps[key] = full;
        }
      }
    }
  };

  for (const r of roots) walk(r);
  return apps;
}

async function scanStoreApps() {
  const storeApps = {};
  if (process.platform !== "win32") return storeApps;
  try {
    const { stdout } = await execFileAsync(
      "powershell.exe",
      [
        "-NoProfile",
        "-Command",
        "Get-StartApps | Select-Object Name,AppID | ConvertTo-Json -Compress",
      ],
      { shell: false, timeout: 4000, windowsHide: true }
    );
    const parsed = JSON.parse(stdout || "[]");
    const list = Array.isArray(parsed) ? parsed : [parsed];
    for (const item of list) {
      if (!item?.Name || !item?.AppID) continue;
      const key = normalizeText(item.Name).replace(/\s+/g, " ").trim();
      if (key && !storeApps[key]) {
        storeApps[key] = `shell:AppsFolder\\${item.AppID}`;
      }
    }
  } catch {}
  return storeApps;
}

/**
 * Inspects the local Windows machine on startup to learn the user's
 * real default browser (e.g. Brave) and all installed Start Menu / Store apps.
 */
export async function detectSystemProfile() {
  const installedBrowsers = {};
  for (const [name, paths] of Object.entries(BROWSER_CANDIDATES)) {
    const found = findFirstExisting(paths);
    if (found) installedBrowsers[name] = found;
  }

  const regPromise =
    process.platform === "win32"
      ? execFileAsync(
          "reg.exe",
          [
            "query",
            "HKCU\\Software\\Microsoft\\Windows\\Shell\\Associations\\UrlAssociations\\https\\UserChoice",
            "/v",
            "ProgId",
          ],
          { shell: false, timeout: 2500 }
        ).catch(() => ({ stdout: "" }))
      : Promise.resolve({ stdout: "" });

  const shortcuts = scanStartMenuShortcuts();
  const localWhatsApp = path.join(os.homedir(), "AppData", "Local", "WhatsApp", "WhatsApp.exe");
  const needAppxWhatsApp = !shortcuts.whatsapp && !fs.existsSync(localWhatsApp) && process.platform === "win32";

  const whatsappPromise = needAppxWhatsApp
    ? execFileAsync(
        "powershell.exe",
        [
          "-NoProfile",
          "-Command",
          "(Get-AppxPackage *WhatsApp* | Select-Object -First 1).PackageFamilyName",
        ],
        { shell: false, timeout: 2500, windowsHide: true }
      ).catch(() => ({ stdout: "" }))
    : Promise.resolve({ stdout: "" });

  const [regRes, storeApps, waRes] = await Promise.all([regPromise, scanStoreApps(), whatsappPromise]);

  let defaultBrowser = null;
  const low = String(regRes?.stdout || "").toLowerCase();
  if (low.includes("brave")) defaultBrowser = "brave";
  else if (low.includes("chrome")) defaultBrowser = "chrome";
  else if (low.includes("msedge")) defaultBrowser = "edge";
  else if (low.includes("firefox")) defaultBrowser = "firefox";

  if (!defaultBrowser && installedBrowsers.brave) {
    defaultBrowser = "brave";
  }

  const installedApps = { ...storeApps, ...shortcuts };
  if (!installedApps.whatsapp) {
    if (fs.existsSync(localWhatsApp)) {
      installedApps.whatsapp = localWhatsApp;
    } else {
      const fam = String(waRes?.stdout || "").trim();
      if (fam) {
        installedApps.whatsapp = `shell:AppsFolder\\${fam}!App`;
      }
    }
  }

  return {
    os: process.platform,
    hostname: os.hostname(),
    totalRamGb: Number((os.totalmem() / 1073741824).toFixed(2)),
    defaultBrowser,
    defaultBrowserPath: defaultBrowser ? installedBrowsers[defaultBrowser] || null : null,
    installedBrowsers,
    installedApps,
  };
}
