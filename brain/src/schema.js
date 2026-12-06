import Ajv from "ajv";

const ajv = new Ajv({ allErrors: true, removeAdditional: true });

const singleActionSchema = {
  type: "object",
  additionalProperties: false,
  required: ["pluginName", "args", "reply"],
  properties: {
    pluginName: { type: "string", minLength: 1, maxLength: 64 },
    args: { type: "object", additionalProperties: true },
    reply: { type: "string", maxLength: 1200 },
  },
};

const multiActionSchema = {
  type: "object",
  additionalProperties: false,
  required: ["actions", "reply"],
  properties: {
    actions: {
      type: "array",
      minItems: 1,
      maxItems: 4,
      items: singleActionSchema,
    },
    reply: { type: "string", maxLength: 1200 },
  },
};

const validateSingle = ajv.compile(singleActionSchema);
const validateMulti = ajv.compile(multiActionSchema);

function validateOne(act, pluginRegistry) {
  const plugin = pluginRegistry.get(act.pluginName);
  if (!plugin) {
    return { valid: false, reason: `Plugin não permitido ou inexistente: ${act.pluginName}` };
  }
  if (plugin.parametersSchema) {
    const validateArgs = ajv.compile(plugin.parametersSchema);
    if (!validateArgs(act.args)) {
      return { valid: false, reason: ajv.errorsText(validateArgs.errors) };
    }
  }
  return { valid: true, action: act, plugin };
}

/**
 * Validates structured LLM action output (single or multi-step) against
 * envelope + plugin allowlist + plugin parametersSchema.
 */
export function validateStructuredAction(payload, pluginRegistry) {
  if (!payload || typeof payload !== "object") {
    return { valid: false, reason: "Resposta não é um objeto JSON." };
  }
  const copy = structuredClone(payload);

  if (Array.isArray(copy.actions)) {
    if (!validateMulti(copy)) {
      return { valid: false, reason: ajv.errorsText(validateMulti.errors) };
    }
    const validated = [];
    for (const item of copy.actions) {
      const check = validateOne(item, pluginRegistry);
      if (!check.valid) return check;
      validated.push(check);
    }
    return {
      valid: true,
      isMulti: true,
      actions: validated,
      reply: copy.reply,
      action: validated[0].action,
      plugin: validated[0].plugin,
    };
  }

  if (!validateSingle(copy)) {
    return { valid: false, reason: ajv.errorsText(validateSingle.errors) };
  }
  return validateOne(copy, pluginRegistry);
}
