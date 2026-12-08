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
  description: "Abre sites permitidos (YouTube Music, YouTube, Gmail, GitHub) ou busca música/pesquisa no Brave.",
  phrases: [
    "abrir navegador",
    "abra o navegador",
    "abre o navegador",
    "abrir brave",
    "abra o brave",
    "abrir google",
    "abrir youtube music",
    "tocar no youtube music",
    "tocar musica",
    "toque uma musica",
    "colocar musica",
    "ouvir musica",
    "tocar ",
    "tocar no youtube",
    "abrir youtube",
    "entre no youtube",
    "abrir github",
    "entre no github",
    "entra no github",
    "abrir gmail",
    "entre no gmail",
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

    const isMusicPlay =
      norm.includes("tocar") ||
      norm.includes("colocar musica") ||
      norm.includes("ouvir musica") ||
      (norm.includes("youtube music") && Boolean(args?.query));

    if (isMusicPlay) {
      const raw = String(args?.query || ctx.rawTranscript || "");
      const song = raw
        .replace(/^(onix|computador|assistente)?\s*/i, "")
        .replace(
          /\b(tocar|toca|toque|colocar|coloca|coloque|botar|bota|ouvir|poderia|pode|quero|por favor|para|pra|uma|um|alguma|algum|musica|música|no|na|do|da|youtube music|youtube)\b/gi,
          " "
        )
        .replace(/[.,!?]+/g, " ")
        .replace(/\s+/g, " ")
        .trim();
      const useYt = norm.includes("youtube") && !norm.includes("youtube music") && !norm.includes("musica");
      if (song) {
        url = useYt
          ? `https://www.youtube.com/results?search_query=${encodeURIComponent(song)}`
          : `https://music.youtube.com/search?q=${encodeURIComponent(song)}`;
        label = `${song} no ${useYt ? "YouTube" : "YouTube Music"}`;
      } else {
        url = ALLOWLISTED_SITES["youtube music"];
        label = "YouTube Music";
      }
    } else if (args?.query || norm.includes("pesquisar no google") || norm.includes("buscar no google")) {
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
