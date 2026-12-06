import { controlPairedPhone } from "../src/integrations/phone_link.js";

export default {
  name: "phone_device",
  description: "Interage com o smartphone pareado (tocar celular, ver bateria, enviar link HTTPS).",
  phrases: [
    "tocar meu celular",
    "achar meu celular",
    "fazer celular tocar",
    "bateria do celular",
    "enviar link pro celular",
  ],
  risk: "low",
  parametersSchema: {
    type: "object",
    additionalProperties: false,
    properties: {
      action: { type: "string", enum: ["ring", "battery", "send_link"] },
      url: { type: "string", maxLength: 300 },
    },
  },
  async execute(args, ctx) {
    const norm = (ctx.transcript || "").toLowerCase();
    let action = args?.action;
    if (!action) {
      if (norm.includes("bateria")) action = "battery";
      else if (norm.includes("link")) action = "send_link";
      else action = "ring";
    }
    if (ctx.dryRun) {
      return { status: "ok", reply: `Ação no celular: ${action}.` };
    }
    return controlPairedPhone({
      action,
      url: args?.url || "",
      execFileFn: ctx.execFileFn,
    });
  },
};
