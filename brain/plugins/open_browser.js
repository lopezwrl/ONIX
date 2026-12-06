import { execFile } from "node:child_process";

const ALLOWLISTED_SITES = {
  "youtube music": "https://music.youtube.com",
  youtube: "https://www.youtube.com",
  github: "https://github.com",
  gmail: "https://mail.google.com",
  outlook: "https://outlook.live.com",
  google: "https://www.google.com",
  whatsapp: "https://web.whatsapp.com",
};

export default {
  name: "open_browser",
  description: "Abre sites permitidos (YouTube Music, YouTube, Gmail, GitHub) ou pesquisa no Google pelo Brave.",
  phrases: [
    "abrir navegador",
    "abrir brave",
    "abrir google",
    "abrir youtube music",
    "abrir youtube",
    "abrir github",
    "abrir gmail",
    "abrir outlook",
    "pesquisar no google",
    "buscar no google",
  ],
  risk: "low",
  parametersSchema: {
    type: "object",
    additionalProperties: false,
    properties: {
      site: { type: "string", maxLength: 40 },
      query: { type: "string", maxLength: 200 },
    },
  },
  async execute(args, ctx) {
    const norm = (ctx.transcript || "").toLowerCase();
    let url = "";
    let label = "navegador";

    if (args?.query || norm.includes("pesquisar no google") || norm.includes("buscar no google")) {
      const q = String(
        args?.query || norm.replace(/.*?(pesquisar|buscar) no google\s*/i, "")
      ).trim();
      if (q) {
        url = `https://www.google.com/search?q=${encodeURIComponent(q)}`;
        label = `pesquisa por ${q}`;
      }
    }

    if (!url) {
      const requestedSite = String(args?.site || "").toLowerCase();
      const matchedKey =
        (requestedSite && ALLOWLISTED_SITES[requestedSite] ? requestedSite : "") ||
        Object.keys(ALLOWLISTED_SITES).find((k) => norm.includes(k)) ||
        "google";
      url = ALLOWLISTED_SITES[matchedKey];
      label = matchedKey;
    }

    if (!url.startsWith("https://")) {
      return { status: "denied", reply: "URL fora do padrão HTTPS permitido." };
    }
    if (ctx.dryRun) {
      return { status: "ok", reply: `Abriria ${url}.` };
    }

    const profile = ctx.systemProfile || {};
    const browserPath = profile.defaultBrowserPath || profile.installedBrowsers?.brave;
    if (browserPath) {
      execFile(browserPath, [url], { shell: false, windowsHide: false }, () => {});
    } else {
      execFile(
        "powershell.exe",
        ["-NoProfile", "-WindowStyle", "Hidden", "-Command", `Start-Process '${url}'`],
        { shell: false, windowsHide: true }
      );
    }
    const browserName = profile.defaultBrowser || "navegador padrão";
    return { status: "ok", reply: `Abrindo ${label} no ${browserName}.` };
  },
};
