const PT_NUMBERS = {
  zero: 0, um: 1, uma: 1, dois: 2, duas: 2, tres: 3, quatro: 4, cinco: 5,
  seis: 6, sete: 7, oito: 8, nove: 9, dez: 10, onze: 11, doze: 12, treze: 13,
  quatorze: 14, catorze: 14, quinze: 15, dezesseis: 16, dezessete: 17,
  dezoito: 18, dezenove: 19, vinte: 20, trinta: 30, quarenta: 40,
  cinquenta: 50, sessenta: 60, setenta: 70, oitenta: 80, noventa: 90,
  cem: 100, mil: 1000,
};

function parsePtNumber(tok) {
  if (/^-?\d+([.,]\d+)?$/.test(tok)) return Number(tok.replace(",", "."));
  return PT_NUMBERS[tok] ?? null;
}

export function evaluateSimpleMath(text) {
  const norm = String(text || "")
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/dividido por/g, "/")
    .replace(/multiplicado por|vezes|x/g, "*")
    .replace(/mais|\+/g, " + ")
    .replace(/menos|-/g, " - ")
    .replace(/\//g, " / ")
    .replace(/\*/g, " * ")
    .replace(/[^\w\s.,+\-*/]/g, " ")
    .trim();

  const rootMatch = norm.match(/raiz quadrada de (\S+)/);
  if (rootMatch) {
    const val = parsePtNumber(rootMatch[1]);
    if (val !== null && val >= 0) return Number(Math.sqrt(val).toFixed(4));
  }

  const tokens = norm.split(/\s+/).filter(Boolean);
  for (let i = 0; i < tokens.length - 2; i += 1) {
    const a = parsePtNumber(tokens[i]);
    const op = tokens[i + 1];
    const b = parsePtNumber(tokens[i + 2]);
    if (a !== null && b !== null && ["+", "-", "*", "/"].includes(op)) {
      if (op === "+") return a + b;
      if (op === "-") return a - b;
      if (op === "*") return a * b;
      if (op === "/") return b === 0 ? null : Number((a / b).toFixed(4));
    }
  }
  return null;
}

export default {
  name: "calculator",
  description: "Resolve cálculos matemáticos simples offline.",
  phrases: ["quanto e", "calcule", "raiz quadrada de"],
  risk: "low",
  parametersSchema: {
    type: "object",
    additionalProperties: false,
    properties: {
      expression: { type: "string", maxLength: 120 },
    },
  },
  async execute(args, ctx) {
    const source = args?.expression || ctx.rawTranscript || "";
    const result = evaluateSimpleMath(source);
    if (result === null) {
      return { status: "error", reply: "Não consegui identificar uma conta válida." };
    }
    const formatted = Number.isInteger(result) ? String(result) : String(result).replace(".", ",");
    return { status: "ok", reply: `O resultado é ${formatted}.` };
  },
};
