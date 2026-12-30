/**
 * WhatsApp Call control plugin:
 * Answers or declines an incoming/active WhatsApp call only when explicitly
 * instructed by the owner (never automatically, blocked in guest mode).
 */

import { performWhatsAppCallAction } from "../src/whatsapp_call_monitor.js";

function normalize(t) {
  return String(t || "")
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "");
}

export default {
  name: "whatsapp_call",
  description: "Atende ou recusa uma chamada do WhatsApp conforme a ordem explícita do dono.",
  risk: "low",
  parametersSchema: {
    type: "object",
    additionalProperties: false,
    properties: {
      action: { type: "string", enum: ["answer", "decline"] },
    },
  },
  phrases: [
    "atender chamada",
    "atender ligacao",
    "atende o whatsapp",
    "atender whatsapp",
    "atender a ligacao",
    "recusar chamada",
    "recusar ligacao",
    "recusa o whatsapp",
    "recusar whatsapp",
    "rejeitar chamada",
    "desligar chamada",
  ],
  async execute(args, ctx) {
    const raw = normalize(ctx.rawTranscript || ctx.transcript || "");
    const action =
      args?.action === "answer" || args?.action === "decline"
        ? args.action
        : /\b(recus|rejeit|deslig|nao|nega|ignora)\b/.test(raw)
        ? "decline"
        : "answer";

    const executor = ctx.callActionFn || performWhatsAppCallAction;
    const res = await executor(action, { dryRun: Boolean(ctx.dryRun) });
    return {
      status: res.ok ? "ok" : "error",
      action,
      reply: res.reply,
    };
  },
};
