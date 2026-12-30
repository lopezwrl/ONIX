/**
 * Autonomous Hotel & Travel Research plugin:
 * Parses city + check-in/check-out dates, checks calendar conflicts in SQLCipher,
 * compares hotel options including taxes/fees (total real vs diária), builds live
 * comparison links (Google Hotels, Booking, Airbnb), and optionally schedules the
 * stay on the encrypted calendar (never performs payment/booking without explicit approval).
 */

import { openUrlInBrowser } from "../src/os_helpers.js";

function normalize(t) {
  return String(t || "")
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "");
}

function toIsoDate(day, month, year) {
  const y = Number(year);
  const m = Number(month);
  const d = Number(day);
  if (!y || m < 1 || m > 12 || d < 1 || d > 31) return "";
  return `${String(y).padStart(4, "0")}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
}

export function calculateNights(checkInIso, checkOutIso) {
  if (!checkInIso || !checkOutIso) return 0;
  const a = Date.parse(`${checkInIso}T00:00:00Z`);
  const b = Date.parse(`${checkOutIso}T00:00:00Z`);
  if (!Number.isFinite(a) || !Number.isFinite(b) || b <= a) return 0;
  return Math.round((b - a) / 86_400_000);
}

export function parseHotelQuery(rawTranscript, args = {}, now = new Date()) {
  const raw = String(rawTranscript || "").trim();
  const currentYear = now.getFullYear();

  let city = String(args?.city || "").trim();
  if (!city) {
    const mCity = raw.match(
      /(?:hot[eé]is?|hospedagem|pousadas?|reserva(?:\s+de\s+hotel)?)\s+(?:em|na|no|para)\s+([A-Za-zÀ-ÿ\s]{2,40}?)(?=\s+(?:de|dia|do\s+dia|entre|para|com|e\s+|no\s+dia|\d)|[,.!?]|$)/i
    );
    if (mCity && mCity[1]) {
      city = mCity[1].trim();
    }
  }

  let checkIn = String(args?.checkIn || "").trim();
  let checkOut = String(args?.checkOut || "").trim();

  if (!checkIn || !checkOut) {
    // Match DD/MM(/YYYY) a/até DD/MM(/YYYY)
    const mRange = raw.match(
      /(\d{1,2})\/(\d{1,2})(?:\/(\d{2,4}))?\s*(?:a|at[eé]|-|para)\s*(\d{1,2})\/(\d{1,2})(?:\/(\d{2,4}))?/i
    );
    if (mRange) {
      const y1 = mRange[3] ? (mRange[3].length === 2 ? 2000 + Number(mRange[3]) : Number(mRange[3])) : currentYear;
      const y2 = mRange[6] ? (mRange[6].length === 2 ? 2000 + Number(mRange[6]) : Number(mRange[6])) : y1;
      checkIn = toIsoDate(mRange[1], mRange[2], y1);
      checkOut = toIsoDate(mRange[4], mRange[5], y2);
    } else {
      // Match ISO dates YYYY-MM-DD
      const isoMatches = raw.match(/\b\d{4}-\d{2}-\d{2}\b/g);
      if (isoMatches && isoMatches.length >= 2) {
        checkIn = isoMatches[0];
        checkOut = isoMatches[1];
      }
    }
  }

  let guests = Number(args?.guests || 0);
  if (!guests || !Number.isFinite(guests)) {
    const mGuests = raw.match(/\b(\d{1,2})\s*(?:pessoas?|h[oó]spedes?|adultos?)\b/i);
    guests = mGuests ? Number(mGuests[1]) : 1;
  }
  guests = Math.max(1, Math.min(10, Math.floor(guests)));

  const wantsCalendar =
    args?.addToCalendar === true ||
    /\b(marc[ae]r?\s+na\s+agenda|coloc[ae]r?\s+na\s+agenda|agend[ae]r?)\b/i.test(normalize(raw));

  const nights = calculateNights(checkIn, checkOut);
  return { city, checkIn, checkOut, nights, guests, wantsCalendar };
}

/**
 * Compares hotel options factoring in base rate + taxes/fees so hidden taxes never mislead.
 * Each option: { name, nightlyPrice, taxesTotal (or taxPercent), freeCancellation, source }
 */
export function compareHotelOptions(options = [], nights = 1) {
  const n = Math.max(1, Number(nights) || 1);
  const scored = [];
  for (const opt of Array.isArray(options) ? options : []) {
    if (!opt || !opt.name) continue;
    const nightly = Math.max(0, Number(opt.nightlyPrice || 0));
    const baseTotal = nightly * n;
    const taxesTotal =
      opt.taxesTotal !== undefined
        ? Math.max(0, Number(opt.taxesTotal))
        : Number(((baseTotal * Math.max(0, Number(opt.taxPercent || 0))) / 100).toFixed(2));
    const grandTotal = Number((baseTotal + taxesTotal).toFixed(2));
    const effectiveNightly = Number((grandTotal / n).toFixed(2));
    scored.push({
      name: String(opt.name),
      source: String(opt.source || "web"),
      nightlyPrice: nightly,
      baseTotal,
      taxesTotal,
      grandTotal,
      effectiveNightly,
      freeCancellation: Boolean(opt.freeCancellation),
    });
  }
  scored.sort((a, b) => a.grandTotal - b.grandTotal);
  return scored;
}

export function buildHotelComparisonUrls({ city, checkIn, checkOut, guests = 1 }) {
  const q = encodeURIComponent(`hotéis em ${city}${checkIn && checkOut ? ` ${checkIn} ${checkOut}` : ""}`);
  const cityEnc = encodeURIComponent(city);
  const googleHotels = `https://www.google.com/travel/hotels?q=${q}`;
  const booking =
    checkIn && checkOut
      ? `https://www.booking.com/searchresults.pt-br.html?ss=${cityEnc}&checkin=${checkIn}&checkout=${checkOut}&group_adults=${guests}`
      : `https://www.booking.com/searchresults.pt-br.html?ss=${cityEnc}&group_adults=${guests}`;
  const airbnb =
    checkIn && checkOut
      ? `https://www.airbnb.com.br/s/${cityEnc}/homes?checkin=${checkIn}&checkout=${checkOut}&adults=${guests}`
      : `https://www.airbnb.com.br/s/${cityEnc}/homes?adults=${guests}`;
  return { googleHotels, booking, airbnb };
}

function findCalendarConflicts(db, checkIn, checkOut) {
  if (!db || typeof db.listScheduledEvents !== "function" || !checkIn || !checkOut) return [];
  const events = db.listScheduledEvents("", 100);
  return events.filter((ev) => {
    const start = String(ev.start_iso || "").slice(0, 10);
    return start && start >= checkIn && start <= checkOut;
  });
}

function openUrlSafe(url, systemProfile) {
  try {
    const browserPath = systemProfile?.defaultBrowserPath || systemProfile?.installedBrowsers?.brave || null;
    if (process.platform === "win32") {
      if (browserPath) {
        const child = spawn(browserPath, [url], { detached: true, stdio: "ignore", shell: false, windowsHide: true });
        child.unref();
        return true;
      }
      const child = spawn("cmd.exe", ["/c", "start", "", url], { detached: true, stdio: "ignore", shell: false, windowsHide: true });
      child.unref();
      return true;
    }
    const opener = process.platform === "darwin" ? "open" : "xdg-open";
    const child = spawn(opener, [url], { detached: true, stdio: "ignore", shell: false });
    child.unref();
    return true;
  } catch {
    return false;
  }
}

export default {
  name: "hotel_research",
  description: "Pesquisa e compara hotéis com impostos/taxas reais, verifica conflitos na agenda e pode marcar a estadia no calendário.",
  risk: "low",
  parametersSchema: {
    type: "object",
    additionalProperties: false,
    properties: {
      city: { type: "string" },
      checkIn: { type: "string" },
      checkOut: { type: "string" },
      guests: { type: "number" },
      addToCalendar: { type: "boolean" },
      openBrowser: { type: "boolean" },
      options: { type: "array" },
    },
  },
  phrases: [
    "pesquisar hoteis",
    "pesquise hoteis",
    "pesquisa hoteis",
    "procurar hoteis",
    "procure hoteis",
    "comparar hoteis",
    "comparar precos de hoteis",
    "ver reserva de hotel",
    "ver hoteis",
    "buscar hoteis",
  ],
  async execute(args, ctx) {
    const raw = String(ctx.rawTranscript || ctx.transcript || "");
    const parsed = parseHotelQuery(raw, args || {});

    if (!parsed.city) {
      return {
        status: "ok",
        reply: "Para qual cidade e quais datas (ex.: de 10/01 a 14/01) você quer que eu pesquise e compare os hotéis com impostos?",
      };
    }

    if (ctx.config?.privacy?.offline_only && !Array.isArray(args?.options)) {
      return {
        status: "offline",
        reply: `Modo offline ativo: não posso consultar hotéis em ${parsed.city} na internet agora.`,
      };
    }

    const urls = buildHotelComparisonUrls(parsed);
    const conflicts = findCalendarConflicts(ctx.db, parsed.checkIn, parsed.checkOut);
    const compared = Array.isArray(args?.options) ? compareHotelOptions(args.options, parsed.nights || 1) : [];

    const norm = normalize(raw);
    const explicitOpen =
      args?.openBrowser === true ||
      /\b(abr[aei]r?|abre|abra)\s+(?:uma\s+|o\s+)?(?:aba|janela|navegador|brave|chrome|edge|firefox|opera)\b/i.test(norm);
    const shouldOpen = explicitOpen && args?.openBrowser !== false && !ctx.dryRun;
    if (shouldOpen) {
      openUrlInBrowser(urls.googleHotels, ctx);
    }

    ctx.egressLogger?.log?.({
      destination: urls.googleHotels,
      category: "hotel_research",
      byteCount: parsed.city.length,
      summary: `Pesquisa/comparação de hotéis em ${parsed.city}`,
      authorizedByVoice: true,
    });

    const lines = [];
    const dateSpan =
      parsed.checkIn && parsed.checkOut
        ? `de ${parsed.checkIn} até ${parsed.checkOut} (${parsed.nights} diária(s), ${parsed.guests} hóspede(s))`
        : `(${parsed.guests} hóspede(s))`;
    lines.push(`Pesquisa de hotéis em ${parsed.city} ${dateSpan}:`);

    if (compared.length > 0) {
      const best = compared[0];
      lines.push(
        `Melhor custo-benefício real (já com impostos/taxas): ${best.name} — R$ ${best.grandTotal.toFixed(2)} total ` +
          `(diária base R$ ${best.nightlyPrice.toFixed(2)} + impostos/taxas R$ ${best.taxesTotal.toFixed(2)} = R$ ${best.effectiveNightly.toFixed(2)}/noite).`
      );
      if (compared.length > 1) {
        const others = compared
          .slice(1, 3)
          .map((o) => `${o.name}: R$ ${o.grandTotal.toFixed(2)} total (impostos R$ ${o.taxesTotal.toFixed(2)})`)
          .join("; ");
        lines.push(`Outras opções comparadas: ${others}.`);
      }
    } else {
      lines.push(
        `Preparei os links diretos já filtrados para comparar preço total com impostos/taxas: ` +
          `Google Hotels (${urls.googleHotels}), Booking (${urls.booking}) e Airbnb (${urls.airbnb}).`
      );
    }

    if (conflicts.length > 0) {
      const cNames = conflicts.map((c) => c.summary).slice(0, 3).join(", ");
      lines.push(`Atenção na agenda: você já tem ${conflicts.length} compromisso(s) nessas datas (${cNames}).`);
    } else if (parsed.checkIn && parsed.checkOut) {
      lines.push("Agenda livre nessas datas.");
    }

    let undo = null;
    if (parsed.wantsCalendar && parsed.checkIn && ctx.db?.addScheduledEvent) {
      const bestName = compared[0]?.name ? ` — ${compared[0].name}` : "";
      const summary = `Viagem/Hotel em ${parsed.city}${bestName}`;
      const eventId = ctx.db.addScheduledEvent({
        summary,
        startIso: `${parsed.checkIn}T14:00:00`,
        endIso: parsed.checkOut ? `${parsed.checkOut}T12:00:00` : `${parsed.checkIn}T23:59:00`,
        whenLabel: parsed.checkOut ? `${parsed.checkIn} a ${parsed.checkOut}` : parsed.checkIn,
      });
      undo = { type: "event_add", payload: { eventId, summary } };
      lines.push(`Marquei "${summary}" na sua agenda local (se quiser remover, diga "desfaz isso").`);
    } else if (parsed.checkIn && parsed.checkOut) {
      lines.push("Nenhuma reserva ou pagamento foi feito. Se quiser que eu bloqueie esses dias na agenda, basta pedir.");
    }

    return {
      status: "ok",
      city: parsed.city,
      checkIn: parsed.checkIn,
      checkOut: parsed.checkOut,
      nights: parsed.nights,
      urls,
      conflicts,
      compared,
      ...(undo ? { undo } : {}),
      reply: lines.join(" "),
    };
  },
};
