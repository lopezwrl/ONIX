import { execFile } from "node:child_process";

const ALLOWLISTED_SITES = {
  youtube: "https://www.youtube.com",
  github: "https://github.com",
  gmail: "https://mail.google.com",
  outlook: "https://outlook.live.com",
  google: "https://www.google.com",
  whatsapp: "https://web.whatsapp.com",
};

export default {
  name: "open_browser",
  description: "Abre sites permitidos ou faz pesquisa no Google no navegador padrão.",
  phrases: [
    "abrir navegador",
    "abrir google",
    "abrir youtube",
    "abrir github",
    "abrir gmail",
    "abrir outlook",
    "abrir whatsapp",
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
    execFile(
      "powershell.exe",
      ["-NoProfile", "-WindowStyle", "Hidden", "-Command", `Start-Process '${url}'`],
      { shell: false, windowsHide: true }
    );
    return { status: "ok", reply: `Abrindo ${label}.` };
  },
};
