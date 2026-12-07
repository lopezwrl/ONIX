---
name: opencode-byok
description: Model-agnostic tool execution and prompt formatting compatible with OpenCode, Ollama, and OpenRouter.
---
# OpenCode & Multi-Model Compatibility
- Keep tool calls atomic, explicit, and schema-strict so smaller or open-weight models (Qwen, DeepSeek, Llama) execute reliably without hallucinating parameters.
- Avoid proprietary model assumptions; rely on standard POSIX/PowerShell commands and standard Git diffs.
