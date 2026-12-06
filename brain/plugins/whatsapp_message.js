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
      text: { type: "string", minLength: 1, maxLength: 500 },
    },
  },
  async execute(args, ctx) {
    const msg =
      String(args?.text || "").trim() ||
      String(ctx.rawTranscript || "")
        .replace(/.*?(mandar|mande|enviar)\s+(uma\s+)?mensagem\s*(no\s+whatsapp)?\s*(dizendo|falando)?\s*/i, "")
        .trim();

    if (ctx.dryRun) {
      return { status: "ok", reply: `Abriria WhatsApp com mensagem: ${msg || "(vazia)"}.` };
    }

    const uri = msg ? `whatsapp://send?text=${encodeURIComponent(msg)}` : "whatsapp:";
    execFile(
      "powershell.exe",
      ["-NoProfile", "-WindowStyle", "Hidden", "-Command", `Start-Process '${uri.replace(/'/g, "''")}'`],
      { shell: false, windowsHide: true }
    );
    return {
      status: "ok",
      reply: msg ? "WhatsApp aberto com a mensagem pronta. Escolha o contato." : "Abrindo o WhatsApp.",
    };
  },
};
