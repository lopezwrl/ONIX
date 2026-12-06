import { fetchTikTokAccountSummary } from "../src/integrations/tiktok_api.js";

export default {
  name: "tiktok",
  description: "Consulta perfil ou vídeos próprios via API oficial do TikTok.",
  phrases: [
    "meu perfil do tiktok",
    "meus videos do tiktok",
    "dados do tiktok",
    "desconectar tiktok",
    "desligar tiktok",
  ],
  risk: "medium",
  parametersSchema: {
    type: "object",
    additionalProperties: false,
    properties: {
      action: { type: "string", enum: ["profile", "videos", "disconnect", "unsupported"] },
    },
  },
  async execute(args, ctx) {
    const norm = (ctx.transcript || "").toLowerCase();
    if (args?.action === "disconnect" || norm.includes("desconectar") || norm.includes("desligar")) {
      ctx.setIntegrationEnabled("tiktok", false);
      return { status: "ok", reply: "Integração do TikTok desligada." };
    }
    if (!ctx.isIntegrationEnabled("tiktok")) {
      return { status: "disabled", reply: "A integração do TikTok está desligada." };
    }

    let action = args?.action;
    if (!action) {
      action = norm.includes("video") ? "videos" : "profile";
    }
    return fetchTikTokAccountSummary({
      action,
      egressLogger: ctx.egressLogger,
      fetchFn: ctx.fetchFn,
    });
  },
};
