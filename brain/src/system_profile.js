import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { normalizeText } from "./security.js";

const execFileAsync = promisify(execFile);

export function detectLocalUserName() {
  try {
    const info = os.userInfo();
    if (info?.username && String(info.username).trim()) {
      return String(info.username).trim();
    }
  } catch {
    // Fallback to env vars below
  }
  const envUser = process.env.USERNAME || process.env.USER || process.env.LOGNAME || "";
  return String(envUser).trim() || "Usuário";
}

export function resolveProfileIdentity(config) {
  if (!config || typeof config !== "object") return config;
  config.profile = config.profile || {};
  const rawOwner = String(config.profile.owner_name || "").trim();
  if (!rawOwner || rawOwner.toLowerCase() === "auto") {
    config.profile.owner_name = detectLocalUserName();
  }
  if (!String(config.profile.developer_name || "").trim()) {
    config.profile.developer_name = "Loreny";
  }
  if (!String(config.profile.computer_name || "").trim()) {
    try {
      config.profile.computer_name = os.hostname();
    } catch {
      config.profile.computer_name = "";
    }
  }
  return config;
}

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
  opera: [
    path.join(os.homedir(), "AppData", "Local", "Programs", "Opera", "opera.exe"),
    path.join(os.homedir(), "AppData", "Local", "Programs", "Opera GX", "opera.exe"),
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

function scanLocalProjects(homeDir = os.homedir()) {
  const candidates = [
    path.join(homeDir, "Desktop"),
    path.join(homeDir, "Documents"),
    path.join(homeDir, "Documentos"),
    path.join(homeDir, "Projects"),
    path.join(homeDir, "projetos"),
    path.join(homeDir, "dev"),
    path.join(homeDir, "workspace"),
  ];
  const found = [];
  const seen = new Set();

  const isProjectDir = (dirPath) => {
    try {
      return (
        fs.existsSync(path.join(dirPath, ".git")) ||
        fs.existsSync(path.join(dirPath, "package.json")) ||
        fs.existsSync(path.join(dirPath, "pyproject.toml"))
      );
    } catch {
      return false;
    }
  };

  const scanDir = (dir, depth) => {
    if (depth > 2 || found.length >= 25 || !fs.existsSync(dir)) return;
    let entries = [];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      if (found.length >= 25) break;
      if (!ent.isDirectory()) continue;
      if (ent.name.startsWith(".") || ent.name === "node_modules" || ent.name === "__pycache__" || ent.name === "venv") {
        continue;
      }
      const full = path.join(dir, ent.name);
      if (isProjectDir(full)) {
        const key = ent.name.toLowerCase();
        if (!seen.has(key)) {
          seen.add(key);
          found.push({ name: ent.name, path: full });
        }
      } else if (depth < 2) {
        scanDir(full, depth + 1);
      }
    }
  };

  for (const root of candidates) {
    scanDir(root, 0);
  }
  return found;
}

function scanUserFolders(homeDir = os.homedir()) {
  const map = {};
  for (const [label, rels] of Object.entries({
    desktop: ["Desktop", "Área de Trabalho"],
    documents: ["Documents", "Documentos"],
    downloads: ["Downloads"],
  })) {
    for (const rel of rels) {
      const full = path.join(homeDir, rel);
      if (fs.existsSync(full)) {
        map[label] = full;
        break;
      }
    }
  }
  return map;
}

function detectDevTools(installedApps = {}) {
  const tools = [];
  const appKeys = Object.keys(installedApps);
  if (appKeys.some((k) => k.includes("visual studio code") || k === "vscode")) tools.push("VS Code");
  if (appKeys.some((k) => k.includes("docker"))) tools.push("Docker");
  if (appKeys.some((k) => k.includes("git"))) tools.push("Git");
  if (appKeys.some((k) => k.includes("postman"))) tools.push("Postman");
  if (appKeys.some((k) => k.includes("figma"))) tools.push("Figma");
  if (process.versions?.node) tools.push(`Node.js ${process.versions.node}`);
  return [...new Set(tools)];
}

/**
 * Saves non-sensitive environment discoveries into the encrypted SQLCipher memory
 * (deduplicated via deterministic env:* keys; never reads secrets or .env files).
 */
export function syncEnvironmentToMemory(db, profile) {
  if (!db || typeof db.upsertPersonalMemory !== "function" || !profile) return 0;
  let saved = 0;

  const user = profile.username || detectLocalUserName();
  const host = profile.hostname || os.hostname();
  const browser = profile.defaultBrowser || "não identificado";
  const tz = profile.timezone || "";
  const ram = profile.totalRamGb ? `${profile.totalRamGb} GB RAM` : "";
  const cpu = profile.cpuModel ? `${profile.cpuModel} (${profile.cpuCores || "?"} núcleos)` : "";

  db.upsertPersonalMemory({
    category: "routine",
    key: "env:machine",
    content: `Neste computador (${host}), o usuário local é ${user}, rodando ${profile.os || process.platform}, navegador padrão ${browser}${ram ? `, ${ram}` : ""}${cpu ? `, CPU ${cpu}` : ""}${tz ? `, fuso ${tz}` : ""}.`,
    tags: ["ambiente", "computador", "usuario", "sistema", String(user).toLowerCase(), String(host).toLowerCase()],
    source: "auto_scan",
  });
  saved += 1;

  if (Array.isArray(profile.localProjects) && profile.localProjects.length > 0) {
    const names = profile.localProjects.slice(0, 12).map((p) => p.name);
    db.upsertPersonalMemory({
      category: "project",
      key: "env:projects",
      content: `Projetos locais encontrados neste computador (${host}): ${names.join(", ")}.`,
      tags: ["projetos", "repositorios", "ambiente", ...names.map((n) => n.toLowerCase())],
      source: "auto_scan",
    });
    saved += 1;
  }

  if (Array.isArray(profile.devTools) && profile.devTools.length > 0) {
    db.upsertPersonalMemory({
      category: "preference",
      key: "env:devtools",
      content: `Ferramentas de trabalho detectadas neste computador: ${profile.devTools.join(", ")}.`,
      tags: ["ferramentas", "ambiente", "desenvolvimento"],
      source: "auto_scan",
    });
    saved += 1;
  }

  return saved;
}

/**
 * Inspects the local machine on startup/install to learn the user's
 * account, hardware, default browser, installed apps, folders, and local projects.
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
  else if (low.includes("opera")) defaultBrowser = "opera";

  if (!defaultBrowser) {
    defaultBrowser = Object.keys(installedBrowsers)[0] || null;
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

  const cpus = os.cpus() || [];
  const timezone = (() => {
    try {
      return Intl.DateTimeFormat().resolvedOptions().timeZone || "";
    } catch {
      return "";
    }
  })();
  const locale = (() => {
    try {
      return Intl.DateTimeFormat().resolvedOptions().locale || "";
    } catch {
      return "";
    }
  })();
  const userFolders = scanUserFolders();
  const localProjects = scanLocalProjects();
  const devTools = detectDevTools(installedApps);

  return {
    os: process.platform,
    osRelease: os.release(),
    arch: os.arch(),
    username: detectLocalUserName(),
    hostname: os.hostname(),
    timezone,
    locale,
    cpuModel: cpus[0]?.model ? String(cpus[0].model).trim() : "",
    cpuCores: cpus.length,
    totalRamGb: Number((os.totalmem() / 1073741824).toFixed(2)),
    defaultBrowser,
    defaultBrowserPath: defaultBrowser ? installedBrowsers[defaultBrowser] || null : null,
    installedBrowsers,
    installedApps,
    userFolders,
    localProjects,
    devTools,
  };
}
