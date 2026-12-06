import { execFile } from "node:child_process";

export default {
  name: "window_control",
  description: "Controla janelas e abas (nova aba, fechar aba, fechar janela/abas, minimizar, mostrar área de trabalho).",
  phrases: [
    "mostrar area de trabalho",
    "minimizar tudo",
    "minimizar janela",
    "trocar janela",
    "fechar aba",
    "fecha essa aba",
    "fechar todas as abas",
    "fechar janela",
    "nova aba",
    "abrir nova aba",
  ],
  risk: "low",
  parametersSchema: {
    type: "object",
    additionalProperties: false,
    properties: {
      action: { type: "string", enum: ["desktop", "minimize", "switch", "close_tab", "new_tab", "close_window"] },
    },
  },
  async execute(args, ctx) {
    const norm = (ctx.transcript || "").toLowerCase();
    let action = args?.action;
    if (!action) {
      if (norm.includes("fechar todas as abas") || norm.includes("fechar janela")) action = "close_window";
      else if (norm.includes("fechar aba") || norm.includes("fecha essa aba")) action = "close_tab";
      else if (norm.includes("nova aba")) action = "new_tab";
      else if (norm.includes("trocar")) action = "switch";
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
    } else if (action === "close_tab") {
      ps = "$w=New-Object -ComObject WScript.Shell; $w.SendKeys('^w')";
    } else if (action === "new_tab") {
      ps = "$w=New-Object -ComObject WScript.Shell; $w.SendKeys('^t')";
    } else if (action === "close_window") {
      ps = "$w=New-Object -ComObject WScript.Shell; $w.SendKeys('%{F4}')";
    } else {
      ps = "$w=New-Object -ComObject WScript.Shell; $w.SendKeys('%{SPACE}n')";
    }
    execFile("powershell.exe", ["-NoProfile", "-WindowStyle", "Hidden", "-Command", ps], {
      shell: false,
      windowsHide: true,
    });
    const replies = {
      desktop: "Mostrando a área de trabalho.",
      switch: "Trocando de janela.",
      close_tab: "Aba fechada.",
      new_tab: "Nova aba aberta.",
      close_window: "Janela fechada.",
      minimize: "Janela minimizada.",
    };
    return { status: "ok", reply: replies[action] || "Feito." };
  },
};
