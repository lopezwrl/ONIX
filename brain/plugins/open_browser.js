import { openUrlInBrowser } from "../src/os_helpers.js";

const ALLOWLISTED_SITES = {
  "youtube music": "https://music.youtube.com",
  youtube: "https://www.youtube.com",
  github: "https://github.com",
  gmail: "https://mail.google.com",
  outlook: "https://outlook.live.com",
  google: "https://www.google.com",
  whatsapp: "https://web.whatsapp.com",
  "google agenda": "https://calendar.google.com",
  agenda: "https://calendar.google.com",
  calendar: "https://calendar.google.com",
  tarefas: "https://tasks.google.com",
  drive: "https://drive.google.com",
  chatgpt: "https://chatgpt.com",
  gemini: "https://gemini.google.com",
};

export default {
  name: "open_browser",
  description: "Abre sites permitidos (YouTube Music, YouTube, Gmail, GitHub) ou busca música/pesquisa no Brave.",
  phrases: [
    "abrir uma nova aba",
    "abre uma nova aba",
    "abra uma nova aba",
    "abrir nova aba",
    "abre nova aba",
    "abra nova aba",
    "abrir aba em segundo plano",
    "abrir nova janela",
    "abre uma nova janela",
    "abrir navegador",
    "abra o navegador",
    "abre o navegador",
    "abrir brave",
    "abra o brave",
    "abrir google",
    "abrir youtube music",
    "tocar no youtube music",
    "tocar musica",
    "toca musica",
    "toca uma musica",
    "tocar uma musica",
    "toque uma musica",
    "colocar musica",
    "coloca uma musica",
    "bota uma musica",
    "bota musica",
    "toca uma playlist",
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
    "abrir agenda",
    "abrir google agenda",
    "abrir tarefas",
    "abrir drive",
    "abrir gemini",
    "abrir chatgpt",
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
      newTab: { type: "boolean" },
      newWindow: { type: "boolean" },
      background: { type: "boolean" },
    },
  },
  async execute(args, ctx) {
    const norm = (ctx.transcript || "").toLowerCase();
    let url = "";
    let label = "navegador";

    const isMusicPlay =
      /\b(toca|tocar|toque)\b/.test(norm) ||
      norm.includes("colocar musica") ||
      norm.includes("ouvir musica") ||
      (String(args?.site || "").toLowerCase() === "youtube music") ||
      (norm.includes("youtube music") && Boolean(args?.query));

    if (isMusicPlay) {
      const raw = String(args?.query || ctx.rawTranscript || "");
      const song = raw
        .replace(/^(onix|computador|assistente)?\s*/i, "")
        .replace(
          /\b(tocar|toca|toque|touca|colocar|coloca|coloque|botar|bota|ouvir|escutar|poderia|pode|preciso|quero|gostaria|que|voce|você|me|por favor|para|pra|uma|um|uns|umas|alguma|algum|aleatorio|aleatória|aleatoria|qualquer|musica|música|musicas|músicas|no|na|do|da|de|youtube music|youtube)\b/gi,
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
      if (!ctx.dryRun && !useYt) {
        const randomQueries = ["lo-fi beats", "jazz instrumental", "synthwave chill", "acoustic chill"];
        const effectiveQuery = song || randomQueries[Math.floor(Math.random() * randomQueries.length)];
        try {
          const fetchImpl = ctx.fetchFn || fetch;
          const res = await fetchImpl(
            `https://www.youtube.com/results?search_query=${encodeURIComponent(effectiveQuery)}`,
            { signal: AbortSignal.timeout(2500) }
          );
          if (res?.ok) {
            const html = await res.text();
            const m = html.match(/"videoId":"([a-zA-Z0-9_-]{11})"/);
            if (m?.[1]) {
              url = `https://music.youtube.com/watch?v=${m[1]}&list=RD${m[1]}`;
              label = song ? `${song} no YouTube Music` : `${effectiveQuery} no YouTube Music`;
            }
          }
        } catch {
          // Fallback to search/home URL if lookup times out
        }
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
    const wantsNewTab = Boolean(args?.newTab) || /\b(nova\s+aba|em\s+outra\s+aba|outra\s+aba)\b/i.test(norm);
    const wantsBackground = Boolean(args?.background) || /\b(segundo\s+plano|em\s+background)\b/i.test(norm);
    const wantsNewWindow =
      Boolean(args?.newWindow) || wantsBackground || /\b(nova\s+janela|para\s+ele|pra\s+ele)\b/i.test(norm);
    const tabCategory = isMusicPlay
      ? "music"
      : url.includes("google.com/search")
        ? "search"
        : `site:${label}`;
    const reuseTitleHint = isMusicPlay
      ? "YouTube"
      : tabCategory === "search"
        ? "Google"
        : label;

    const tabsMap = ctx.sessionState?.reusableTabs || (ctx.sessionState ? (ctx.sessionState.reusableTabs = {}) : null);
    const canReuse = !wantsNewTab && !wantsNewWindow && Boolean(tabsMap?.[tabCategory]);
    openUrlInBrowser(url, {
      ...ctx,
      reuseTab: canReuse,
      reuseTitleHint,
      newWindow: wantsNewWindow,
      background: wantsBackground,
    });
    if (tabsMap) {
      tabsMap[tabCategory] = true;
    }

    const browserName = profile.defaultBrowser || "navegador padrão";
    const modeSuffix = wantsBackground
      ? " (em segundo plano)"
      : wantsNewWindow
        ? " (em uma nova janela)"
        : canReuse
          ? " (na mesma aba)"
          : "";
    return {
      status: "ok",
      reusedTab: canReuse,
      newWindow: wantsNewWindow,
      background: wantsBackground,
      ...(isMusicPlay ? { controlAction: "media_started" } : {}),
      reply: `Abrindo ${label} no ${browserName}${modeSuffix}.`,
    };
  },
};
