import { execFile } from "node:child_process";

export default {
  name: "open_terminal",
  description: "Abre o terminal ou PowerShell (risco médio, ou administrador com UAC).",
  phrases: [
    "abrir terminal",
    "abre terminal",
    "abre o terminal",
    "abrir o terminal",
    "abrir powershell",
    "abrir terminal como administrador",
  ],
  risk: "medium",
  parametersSchema: {
    type: "object",
    additionalProperties: false,
    properties: {
      shell: { type: "string", enum: ["powershell", "cmd"] },
      asAdmin: { type: "boolean" },
    },
  },
  async execute(args, ctx) {
    const norm = (ctx.transcript || "").toLowerCase();
    const useCmd = args?.shell === "cmd" || norm.includes("cmd");
    const asAdmin = Boolean(args?.asAdmin) || norm.includes("administrador") || norm.includes("admin");
    const exe = useCmd ? "cmd.exe" : "powershell.exe";
    if (ctx.dryRun) {
      return { status: "ok", reply: `Abriria terminal ${exe}${asAdmin ? " como administrador" : ""}.` };
    }
    const psCmd = asAdmin
      ? `Start-Process '${exe}' -Verb RunAs`
      : `Start-Process '${exe}'`;
    execFile("powershell.exe", ["-NoProfile", "-WindowStyle", "Hidden", "-Command", psCmd], {
      shell: false,
      windowsHide: true,
    });
    return {
      status: "ok",
      reply: `Terminal ${useCmd ? "CMD" : "PowerShell"} aberto${asAdmin ? " como administrador" : ""}.`,
    };
  },
};
