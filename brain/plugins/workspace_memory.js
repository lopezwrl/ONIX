import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const SESSION_REL = path.join("data", "workspace_session.json");
const MAX_ITEMS = 10;

function getSessionPath(rootDir) {
  return path.join(rootDir || process.cwd(), SESSION_REL);
}

export function loadWorkspaceSession(rootDir) {
  const filePath = getSessionPath(rootDir);
  try {
    if (!fs.existsSync(filePath)) return { urls: [], folders: [], updatedAt: null };
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
    return {
      urls: Array.isArray(parsed.urls) ? parsed.urls : [],
      folders: Array.isArray(parsed.folders) ? parsed.folders : [],
      updatedAt: parsed.updatedAt || null,
    };
  } catch {
    return { urls: [], folders: [], updatedAt: null };
  }
}

export function recordWorkspaceItem(rootDir, { url = "", folder = "", label = "" } = {}) {
  const filePath = getSessionPath(rootDir);
  const data = loadWorkspaceSession(rootDir);
  if (url && /^https?:\/\//i.test(url)) {
    data.urls = [{ url, label: label || url }, ...data.urls.filter((u) => u.url !== url)].slice(0, MAX_ITEMS);
  }
  if (folder && fs.existsSync(folder)) {
    const name = path.basename(folder);
    data.folders = [{ path: folder, name }, ...data.folders.filter((f) => f.path !== folder)].slice(0, MAX_ITEMS);
  }
  data.updatedAt = new Date().toISOString();
  try {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, JSON.stringify(data, null, 2), "utf8");
  } catch {
    // Non-fatal
  }
  return data;
}

export function listRecentProjects() {
  const roots = [
    path.join(os.homedir(), "OneDrive", "Desktop", "Projetos-GitHub"),
    path.join(os.homedir(), "Desktop", "Projetos-GitHub"),
    path.join(os.homedir(), "Projetos-GitHub"),
  ];
  const found = [];
  for (const r of roots) {
    if (!fs.existsSync(r)) continue;
    try {
      for (const entry of fs.readdirSync(r, { withFileTypes: true })) {
        if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
        const full = path.join(r, entry.name);
        const stat = fs.statSync(full);
        found.push({ name: entry.name, path: full, mtimeMs: stat.mtimeMs });
      }
      break;
    } catch {
      // ignore
    }
  }
  return found.sort((a, b) => b.mtimeMs - a.mtimeMs);
}

export function getSessionSuggestion(rootDir) {
  const session = loadWorkspaceSession(rootDir);
  const projects = listRecentProjects();
  const parts = [];
  if (session.urls.length > 0) {
    parts.push(`${session.urls.length} aba(s) (${session.urls.slice(0, 2).map((u) => u.label || u.url).join(", ")})`);
  }
  if (session.folders.length > 0) {
    parts.push(`a pasta ${session.folders[0].name}`);
  } else if (projects.length > 0) {
    parts.push(`o projeto ${projects[0].name}`);
  }
  return parts.length > 0 ? parts.join(" e ") : "";
}

function openUrlInBrowser(url) {
  execFile("cmd.exe", ["/c", "start", "", url], { shell: false, windowsHide: true });
}

function openFolderInExplorer(folderPath) {
  execFile("explorer.exe", [folderPath], { shell: false, windowsHide: true });
}

export default {
  name: "workspace_memory",
  description: "Lembra e reabre abas anteriores, pastas e projetos recentes do computador.",
  phrases: [
    "abrir abas anteriores",
    "reabrir abas",
    "restaurar sessao",
    "quais abas eu estava vendo",
    "o que eu estava mexendo",
    "meus projetos",
    "abrir projeto",
    "abrir pasta",
  ],
  risk: "low",
  parametersSchema: {
    type: "object",
    additionalProperties: false,
    properties: {
      action: { type: "string", enum: ["summary", "restore", "open_project"] },
      project: { type: "string", maxLength: 120 },
    },
  },
  async execute(args, ctx) {
    const norm = (ctx.transcript || "").toLowerCase();
    let action = args?.action;
    if (!action) {
      if (norm.includes("reabrir") || norm.includes("abas anteriores") || norm.includes("restaurar")) {
        action = "restore";
      } else if (norm.includes("abrir projeto") || norm.includes("abrir pasta")) {
        action = "open_project";
      } else {
        action = "summary";
      }
    }

    const session = loadWorkspaceSession(ctx.rootDir);
    const projects = listRecentProjects();

    if (action === "open_project") {
      const q = String(args?.project || norm.replace(/.*?\b(?:projeto|pasta)\b\s*/i, "")).trim().toLowerCase();
      const match = projects.find((p) => p.name.toLowerCase().includes(q)) || projects[0];
      if (!match) {
        return { status: "ok", reply: "Não encontrei essa pasta de projeto." };
      }
      if (!ctx.dryRun) {
        openFolderInExplorer(match.path);
        recordWorkspaceItem(ctx.rootDir, { folder: match.path });
      }
      return { status: "ok", reply: `Abrindo o projeto ${match.name}.` };
    }

    if (action === "restore") {
      const urls = session.urls.slice(0, 5);
      const folder = session.folders[0] || (projects[0] ? { name: projects[0].name, path: projects[0].path } : null);
      if (urls.length === 0 && !folder) {
        return { status: "ok", reply: "Ainda não há abas ou pastas salvas da sessão anterior." };
      }
      if (!ctx.dryRun) {
        for (const u of urls) openUrlInBrowser(u.url);
        if (folder) openFolderInExplorer(folder.path);
      }
      const desc = [];
      if (urls.length > 0) desc.push(`${urls.length} aba(s)`);
      if (folder) desc.push(`a pasta ${folder.name}`);
      return { status: "ok", reply: `Reabrindo ${desc.join(" e ")}.` };
    }

    const summary = getSessionSuggestion(ctx.rootDir);
    const projNames = projects.slice(0, 4).map((p) => p.name).join(", ");
    if (!summary && !projNames) {
      return { status: "ok", reply: "Ainda não registrei abas ou projetos recentes." };
    }
    return {
      status: "ok",
      reply: `Você estava mexendo em ${summary || "projetos recentes"}. Pastas recentes: ${projNames || "nenhuma"}. Quer que eu reabra?`,
    };
  },
};
