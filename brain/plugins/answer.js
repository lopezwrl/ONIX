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
    },
  },
  async execute(args) {
    return { status: "ok", reply: String(args.text || "").trim() };
  },
};
