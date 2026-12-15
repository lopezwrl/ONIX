import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { getPlatform } from "../src/os_helpers.js";

const execFileAsync = promisify(execFile);

const CURRENCY_ALIASES = {
  dolar: "USD",
  dolares: "USD",
  usd: "USD",
  euro: "EUR",
  euros: "EUR",
  eur: "EUR",
  libra: "GBP",
  libras: "GBP",
  gbp: "GBP",
  real: "BRL",
  reais: "BRL",
  brl: "BRL",
  iene: "JPY",
  jpy: "JPY",
};

function resolveCurrencyCode(raw, fallback = "USD") {
  const norm = String(raw || "")
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .trim();
  return CURRENCY_ALIASES[norm] || (norm.length === 3 ? norm.toUpperCase() : fallback);
}

export default {
  name: "quick_utilities",
  description: "Utilitários rápidos: cotação/conversão de moedas (dólar, euro) e leitura da área de transferência (texto copiado).",
  phrases: [
    "quanto esta o dolar",
    "cotacao do dolar",
    "quanto esta o euro",
    "converter dolar para real",
    "leia o que eu copiei",
    "o que esta copiado",
    "ler area de transferencia",
  ],
  risk: "low",
  parametersSchema: {
    type: "object",
    additionalProperties: false,
    properties: {
      mode: { type: "string", enum: ["currency", "clipboard_read"] },
      amount: { type: "number" },
      fromCurrency: { type: "string", maxLength: 20 },
      toCurrency: { type: "string", maxLength: 20 },
    },
  },
  async execute(args, ctx) {
    const norm = (ctx.transcript || "").toLowerCase();
    let mode = args?.mode;
    if (!mode) {
      if (norm.includes("copi") || norm.includes("transferencia")) mode = "clipboard_read";
      else mode = "currency";
    }

    if (mode === "clipboard_read") {
      if (ctx.dryRun) {
        return { status: "ok", reply: "Leria o texto da área de transferência." };
      }
      if (getPlatform(ctx) !== "win32") {
        return { status: "error", reply: "Leitura da área de transferência disponível apenas no Windows." };
      }
      const execFn = ctx.execFileFn || execFileAsync;
      try {
        const { stdout } = await execFn(
          "powershell.exe",
          ["-NoProfile", "-WindowStyle", "Hidden", "-Command", "Get-Clipboard"],
          { shell: false, timeout: 4000, windowsHide: true }
        );
        const text = String(stdout || "").trim();
        if (!text) {
          return { status: "ok", reply: "Sua área de transferência está vazia no momento." };
        }
        const preview = text.length > 260 ? `${text.slice(0, 257)}...` : text;
        return { status: "ok", clipboardText: text, reply: `O que está copiado agora: ${preview}` };
      } catch {
        return { status: "error", reply: "Não consegui ler a área de transferência agora." };
      }
    }

    // Currency conversion via free Frankfurter API (ECB rates, no API key)
    const amount = Number(args?.amount || 1) > 0 ? Number(args?.amount || 1) : 1;
    let from = resolveCurrencyCode(args?.fromCurrency, norm.includes("euro") ? "EUR" : "USD");
    let to = resolveCurrencyCode(args?.toCurrency, "BRL");
    if (from === to) to = from === "BRL" ? "USD" : "BRL";

    const url = `https://api.frankfurter.app/latest?amount=${encodeURIComponent(amount)}&from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`;
    ctx.egressLogger?.log({
      destination: url,
      category: "currency_lookup",
      summary: `Cotação ${amount} ${from} -> ${to}`,
      authorizedByVoice: true,
    });
    try {
      const res = await (ctx.fetchFn || fetch)(url, { signal: AbortSignal.timeout(6000) });
      if (!res.ok) {
        return { status: "error", reply: `Não consegui consultar a cotação de ${from} agora.` };
      }
      const data = await res.json();
      const val = Number(data?.rates?.[to]);
      if (!Number.isFinite(val)) {
        return { status: "error", reply: `Cotação indisponível para ${from} em ${to}.` };
      }
      const formatted = val.toFixed(2).replace(".", ",");
      return { status: "ok", rate: val, reply: `${amount} ${from} equivale a ${formatted} ${to} hoje.` };
    } catch {
      return { status: "offline", reply: "Sem internet para consultar a cotação agora." };
    }
  },
};
