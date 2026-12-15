export default {
  name: "answer",
  description: "Responde perguntas gerais ou conversas por voz usando texto estruturado do Gemini/LLM.",
  phrases: [],
  risk: "low",
  parametersSchema: {
    type: "object",
    additionalProperties: false,
    required: ["text"],
    properties: {
      text: { type: "string", minLength: 1, maxLength: 1200 },
      pacing: { type: "string", enum: ["normal", "slow"] },
    },
  },
  async execute(args) {
    const out = { status: "ok", reply: String(args.text || "").trim() };
    if (args?.pacing === "slow") {
      out.controlAction = "tts_pace_once_slow";
    }
    return out;
  },
};
