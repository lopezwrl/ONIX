import { execFile } from "node:child_process";

export default {
  name: "open_terminal",
  description: "Abre o terminal ou PowerShell (risco médio, exige confirmação).",
  phrases: ["abrir terminal", "abrir powershell"],
  risk: "medium",
  parametersSchema: {
    type: "object",
    additionalProperties: false,
    properties: {
      shell: { type: "string", enum: ["powershell", "cmd"] },
    },
  },
  async execute(args, ctx) {
    const norm = (ctx.transcript || "").toLowerCase();
    const usePs = args?.shell === "powershell" || norm.includes("powershell");
    const exe = usePs ? "powershell.exe" : "cmd.exe";
    if (ctx.dryRun) {
      return { status: "ok", reply: `Abriria terminal ${exe}.` };
    }
    execFile("cmd.exe", ["/c", "start", exe], { shell: false }, () => {});
    return { status: "ok", reply: `Terminal ${usePs ? "PowerShell" : "CMD"} aberto.` };
  },
};
