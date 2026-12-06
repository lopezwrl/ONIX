import { execFile } from "node:child_process";

export default {
  name: "window_control",
  description: "Controla janelas no Windows (mostrar área de trabalho, minimizar, alternar janela).",
  phrases: [
    "mostrar area de trabalho",
    "minimizar tudo",
    "minimizar janela",
    "trocar janela",
  ],
  risk: "low",
  parametersSchema: {
    type: "object",
    additionalProperties: false,
    properties: {
      action: { type: "string", enum: ["desktop", "minimize", "switch"] },
    },
  },
  async execute(args, ctx) {
    const norm = (ctx.transcript || "").toLowerCase();
    let action = args?.action;
    if (!action) {
      if (norm.includes("trocar")) action = "switch";
      else if (norm.includes("area de trabalho") || norm.includes("minimizar tudo")) action = "desktop";
      else action = "minimize";
    }

    if (ctx.dryRun) {
      return { status: "ok", reply: `Ação de janela: ${action}.` };
    }

    let ps = "";
    if (action === "desktop") {
      ps = "(New-Object -ComObject Shell.Application).MinimizeAll()";
    } else if (action === "switch") {
      ps = "$w=New-Object -ComObject WScript.Shell; $w.SendKeys('%{TAB}')";
    } else {
      ps = "$w=New-Object -ComObject WScript.Shell; $w.SendKeys('%{SPACE}n')";
    }
    execFile("powershell.exe", ["-NoProfile", "-WindowStyle", "Hidden", "-Command", ps], {
      shell: false,
      windowsHide: true,
    });
    return { status: "ok", reply: "Feito." };
  },
};
