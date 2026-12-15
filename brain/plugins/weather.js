import { resolveUserCity } from "../src/briefing.js";

const WEATHER_CODES_PT = {
  0: "céu limpo",
  1: "poucas nuvens",
  2: "parcialmente nublado",
  3: "nublado",
  45: "com neblina",
  51: "com chuvisco leve",
  61: "com chuva leve",
  63: "com chuva moderada",
  65: "com chuva forte",
  80: "com pancadas de chuva",
  95: "com trovoadas",
};

export default {
  name: "weather",
  description: "Consulta a previsão do tempo atual sem precisar de chave de API (Open-Meteo).",
  phrases: [
    "como esta o tempo",
    "qual o clima",
    "qual e o clima",
    "clima de hoje",
    "previsao do tempo",
    "qual a temperatura",
    "vai chover hoje",
    "clima hoje",
    "clima em",
  ],
  risk: "low",
  parametersSchema: {
    type: "object",
    additionalProperties: false,
    properties: {
      city: { type: "string", maxLength: 80 },
    },
  },
  async execute(args, ctx) {
    const norm = (ctx.transcript || "").toLowerCase();
    const cityMatch = norm.match(/\b(?:em|na|no|para)\s+([a-z\s]{2,40})$/i);
    const fetchFn = ctx.fetchFn || fetch;
    let city = String(args?.city || (cityMatch ? cityMatch[1] : "")).trim();
    if (!city) {
      const resolved = await resolveUserCity({
        config: ctx.config,
        egressLogger: ctx.egressLogger,
        fetchFn,
        allowNetwork: !ctx.dryRun,
      });
      city = resolved.city || "Teresina";
    }

    try {
      const geoUrl = `https://geocoding-api.open-meteo.com/v1/search?name=${encodeURIComponent(city)}&count=1&language=pt&format=json`;
      ctx.egressLogger.log({
        destination: geoUrl,
        category: "weather_open_meteo",
        summary: `Geocodificação para clima (${city})`,
        authorizedByVoice: true,
      });
      const gRes = await fetchFn(geoUrl, { signal: AbortSignal.timeout(8000) });
      if (!gRes.ok) return { status: "error", reply: "Não consegui consultar o clima agora." };
      const gData = await gRes.json();
      const place = gData?.results?.[0];
      if (!place) return { status: "error", reply: `Não encontrei a cidade ${city}.` };

      const wxUrl = `https://api.open-meteo.com/v1/forecast?latitude=${place.latitude}&longitude=${place.longitude}&current=temperature_2m,weather_code&timezone=auto`;
      ctx.egressLogger.log({
        destination: wxUrl,
        category: "weather_open_meteo",
        summary: `Previsão do tempo (${place.name})`,
        authorizedByVoice: true,
      });
      const wRes = await fetchFn(wxUrl, { signal: AbortSignal.timeout(8000) });
      if (!wRes.ok) return { status: "error", reply: "Erro ao obter temperatura atual." };
      const wData = await wRes.json();
      const temp = Math.round(Number(wData?.current?.temperature_2m ?? 0));
      const code = Number(wData?.current?.weather_code ?? 0);
      const desc = WEATHER_CODES_PT[code] || "com tempo variável";
      return {
        status: "ok",
        reply: `Em ${place.name}, está fazendo ${temp} graus, ${desc}.`,
      };
    } catch {
      return { status: "offline", reply: "Estou sem internet para consultar a previsão do tempo." };
    }
  },
};
