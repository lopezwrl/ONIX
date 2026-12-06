import Ajv from "ajv";

const ajv = new Ajv({ allErrors: true, removeAdditional: true });

const llmActionSchema = {
  type: "object",
  additionalProperties: false,
  required: ["pluginName", "args", "reply"],
  properties: {
    pluginName: { type: "string", minLength: 1, maxLength: 64 },
    args: { type: "object", additionalProperties: true },
    reply: { type: "string", maxLength: 1200 },
  },
};

const validateActionEnvelope = ajv.compile(llmActionSchema);

/**
 * Validates structured LLM action output against envelope + plugin allowlist + plugin parametersSchema.
 */
export function validateStructuredAction(payload, pluginRegistry) {
  if (!payload || typeof payload !== "object") {
    return { valid: false, reason: "Resposta não é um objeto JSON." };
  }
  const copy = structuredClone(payload);
  if (!validateActionEnvelope(copy)) {
    return { valid: false, reason: ajv.errorsText(validateActionEnvelope.errors) };
  }
  const plugin = pluginRegistry.get(copy.pluginName);
  if (!plugin) {
    return { valid: false, reason: `Plugin não permitido ou inexistente: ${copy.pluginName}` };
  }
  if (plugin.parametersSchema) {
    const validateArgs = ajv.compile(plugin.parametersSchema);
    if (!validateArgs(copy.args)) {
      return { valid: false, reason: ajv.errorsText(validateArgs.errors) };
    }
  }
  return { valid: true, action: copy, plugin };
}
