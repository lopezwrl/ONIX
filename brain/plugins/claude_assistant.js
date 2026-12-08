import { execFile } from "node:child_process";

export default {
  name: "claude_assistant",
  description: "Abre o Claude (site ou aplicativo) e inicia novo chat ou projeto.",
  phrases: [
    "abrir claude",
    "abre o claude",
    "novo chat no claude",
    "novo projeto no claude",
  ],
  risk: "low",
  parametersSchema: {
    type: "object",
    additionalProperties: false,
    properties: {
      action: { type: "string", enum: ["open", "new_chat", "new_project"] },
      prompt: { type: "string", maxLength: 400 },
    },
  },
  async execute(args, ctx) {
    const action = String(args?.action || "").trim();
    if (!action && !ctx.matchedPhrase) {
      return {
        status: "ok",
        reply: "Quer que eu abra um novo chat ou um novo projeto no Claude?",
      };
    }
    const url =
      action === "new_project"
        ? "https://claude.ai/projects"
        : "https://claude.ai/new";
    if (ctx.dryRun) {
      return { status: "ok", reply: `Abriria Claude em ${url}.`, url };
    }
    if (process.platform === "win32") {
      execFile(
        "powershell.exe",
        ["-NoProfile", "-WindowStyle", "Hidden", "-Command", `Start-Process '${url}'`],
        { shell: false, windowsHide: true }
      );
    }
    return { status: "ok", reply: "Abrindo o Claude.", url };
  },
};
