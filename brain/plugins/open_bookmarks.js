import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

function flattenBookmarks(node, out = []) {
  if (!node) return out;
  if (node.type === "url" && node.url && node.name) {
    out.push({ name: String(node.name), url: String(node.url) });
  }
  if (Array.isArray(node.children)) {
    for (const ch of node.children) flattenBookmarks(ch, out);
  }
  return out;
}

export function readBraveBookmarks() {
  const bmPath = path.join(
    os.homedir(),
    "AppData",
    "Local",
    "BraveSoftware",
    "Brave-Browser",
    "User Data",
    "Default",
    "Bookmarks"
  );
  if (!fs.existsSync(bmPath)) return [];
  const data = JSON.parse(fs.readFileSync(bmPath, "utf8"));
  const roots = data?.roots || {};
  const list = [];
  for (const root of Object.values(roots)) flattenBookmarks(root, list);
  return list;
}

export default {
  name: "open_bookmarks",
  description: "Lista ou abre favoritos salvos no navegador Brave.",
  phrases: [
    "entre nos favoritos",
    "entrar nos favoritos",
    "abrir favoritos",
    "abre os favoritos",
    "abrir favorito",
    "meus favoritos",
  ],
  risk: "low",
  parametersSchema: {
    type: "object",
    additionalProperties: false,
    properties: {
      query: { type: "string", maxLength: 100 },
    },
  },
  async execute(args, ctx) {
    const bookmarks = ctx.bookmarksOverride || readBraveBookmarks();
    if (!bookmarks.length) {
      return { status: "error", reply: "Não encontrei favoritos salvos no Brave." };
    }
    const norm = (ctx.transcript || "").toLowerCase();
    const query = String(
      args?.query ||
        norm.replace(/^(entre nos|entrar nos|abrir|abre os|abrir|meus)\s+favoritos?\s*/i, "")
    ).trim();

    if (query) {
      const hit = bookmarks.find((b) => b.name.toLowerCase().includes(query));
      if (hit && hit.url.startsWith("https://")) {
        if (!ctx.dryRun) {
          const browserPath = ctx.systemProfile?.defaultBrowserPath || ctx.systemProfile?.installedBrowsers?.brave;
          if (browserPath) {
            execFile(browserPath, [hit.url], { shell: false }, () => {});
          }
        }
        return { status: "ok", reply: `Abrindo favorito ${hit.name} no Brave.` };
      }
    }

    const top = bookmarks.slice(0, 5).map((b) => b.name);
    return { status: "ok", reply: `Seus favoritos no Brave incluem: ${top.join(", ")}.` };
  },
};
