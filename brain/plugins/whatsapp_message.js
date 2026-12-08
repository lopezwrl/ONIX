import { execFile } from "node:child_process";

export default {
  name: "whatsapp_message",
  description: "Abre o WhatsApp com uma mensagem pronta para enviar (risco médio, exige confirmação).",
  phrases: [
    "mandar mensagem no whatsapp",
    "mande uma mensagem no whatsapp",
    "enviar mensagem no whatsapp",
    "mandar mensagem",
    "mande uma mensagem",
  ],
  risk: "medium",
  parametersSchema: {
    type: "object",
    additionalProperties: false,
    properties: {
      recipient: { type: "string", minLength: 1, maxLength: 120 },
      text: { type: "string", minLength: 1, maxLength: 500 },
    },
  },
  confirmationMessage(args, ctx) {
    const recipient = String(args?.recipient || "").trim();
    const msg = String(args?.text || "").trim();
    if (recipient && msg) {
      return `Posso enviar no WhatsApp para ${recipient}: "${msg}"? Diga sim ou não.`;
    }
    if (msg) {
      return `Posso abrir o WhatsApp com a mensagem: "${msg}"? Diga sim ou não.`;
    }
    return `Confirma abrir o WhatsApp para enviar mensagem? Diga sim ou não.`;
  },
  async execute(args, ctx) {
    const recipient = String(args?.recipient || "").trim();
    const msg =
      String(args?.text || "").trim() ||
      String(ctx.rawTranscript || "")
        .replace(/.*?(mandar|mande|enviar)\s+(uma\s+)?mensagem\s*(no\s+whatsapp)?\s*(para\s+[^:]+:)?\s*(dizendo|falando)?\s*/i, "")
        .trim();

    if (ctx.dryRun) {
      return {
        status: "ok",
        reply: recipient
          ? `Enviaria WhatsApp para ${recipient}: ${msg || "(vazia)"}.`
          : `Abriria WhatsApp com mensagem: ${msg || "(vazia)"}.`,
      };
    }

    const uri = msg ? `whatsapp://send?text=${encodeURIComponent(msg)}` : "whatsapp:";
    execFile(
      "powershell.exe",
      ["-NoProfile", "-WindowStyle", "Hidden", "-Command", `Start-Process '${uri.replace(/'/g, "''")}'`],
      { shell: false, windowsHide: true }
    );
    return {
      status: "ok",
      reply: recipient
        ? `WhatsApp aberto para ${recipient} com a mensagem pronta.`
        : msg
          ? "WhatsApp aberto com a mensagem pronta. Escolha o contato."
          : "Abrindo o WhatsApp.",
    };
  },
};
