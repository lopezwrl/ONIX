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
    "fechar tudo",
    "fechar janela",
    "nova aba",
    "abrir nova aba",
  ],
  risk: "low",
  parametersSchema: {
    type: "object",
    additionalProperties: false,
    properties: {
      action: { type: "string", enum: ["desktop", "minimize", "switch", "close_tab", "new_tab", "close_window", "close_all"] },
    },
  },
  async execute(args, ctx) {
    const norm = (ctx.transcript || "").toLowerCase();
    let action = args?.action;
    if (!action) {
      if (norm.includes("fechar tudo") || norm.includes("fechar todas as abas")) action = "close_all";
      else if (norm.includes("fechar janela")) action = "close_window";
      else if (norm.includes("fechar aba") || norm.includes("fecha essa aba")) action = "close_tab";
      else if (norm.includes("nova aba")) action = "new_tab";
      else if (norm.includes("trocar")) action = "switch";
      else if (norm.includes("area de trabalho") || norm.includes("minimizar tudo")) action = "desktop";
      else action = "minimize";
    }

    if (ctx.dryRun) {
      return { status: "ok", reply: `Ação de janela: ${action}.` };
    }

    // Never close Ônix's own orb, Python/Node processes, or terminal/IDE windows
    const protectedProcs = "@('python','pythonw','node','WindowsTerminal','cmd','powershell','pwsh','conhost','explorer','ApplicationFrameHost','TextInputHost','Code')";
    const selfGuard = [
      "Add-Type -Namespace Win32 -Name fg -MemberDefinition '[DllImport(\"user32.dll\")] public static extern IntPtr GetForegroundWindow(); [DllImport(\"user32.dll\")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);';",
      "$h = [Win32.fg]::GetForegroundWindow();",
      "$pId = 0; [void][Win32.fg]::GetWindowThreadProcessId($h, [ref]$pId);",
      "$proc = Get-Process -Id $pId -ErrorAction SilentlyContinue;",
      "$title = if ($proc) { $proc.MainWindowTitle } else { '' };",
      "$pname = if ($proc) { $proc.ProcessName } else { '' };",
      `if ($title -match 'Ônix|Assistente|assistente-voz|ONIX' -or $pname -in ${protectedProcs}) { Write-Output 'SELF_PROTECTED'; exit 0 }`,
    ].join(" ");

    let ps = "";
    if (action === "desktop") {
      ps = "(New-Object -ComObject Shell.Application).MinimizeAll()";
    } else if (action === "switch") {
      ps = "$w=New-Object -ComObject WScript.Shell; $w.SendKeys('%{TAB}')";
    } else if (action === "close_tab") {
      ps = `${selfGuard} $w=New-Object -ComObject WScript.Shell; $w.SendKeys('^w')`;
    } else if (action === "new_tab") {
      ps = "$w=New-Object -ComObject WScript.Shell; $w.SendKeys('^t')";
    } else if (action === "close_all") {
      ps = `Get-Process | Where-Object { $_.MainWindowHandle -ne 0 -and $_.MainWindowTitle -notmatch 'Ônix|Assistente|assistente-voz|ONIX' -and $_.ProcessName -notin ${protectedProcs} } | ForEach-Object { $_.CloseMainWindow() | Out-Null }`;
    } else if (action === "close_window") {
      ps = `${selfGuard} $w=New-Object -ComObject WScript.Shell; $w.SendKeys('%{F4}')`;
    } else {
      ps = "$w=New-Object -ComObject WScript.Shell; $w.SendKeys('%{SPACE}n')";
    }

    const out = await new Promise((resolve) => {
      execFile(
        "powershell.exe",
        ["-NoProfile", "-WindowStyle", "Hidden", "-Command", ps],
        { shell: false, windowsHide: true, timeout: 6000 },
        (_err, stdout) => resolve(String(stdout || "").trim())
      );
    });
    if (out.includes("SELF_PROTECTED")) {
      return { status: "ok", reply: "Não vou fechar minha própria janela, Loreny." };
    }
    const replies = {
      desktop: "Mostrando a área de trabalho.",
      switch: "Trocando de janela.",
      close_tab: "Aba fechada.",
      new_tab: "Nova aba aberta.",
      close_window: "Janela fechada.",
      close_all: "Fechei as outras janelas e mantive o Ônix aberto.",
      minimize: "Janela minimizada.",
    };
    return { status: "ok", reply: replies[action] || "Feito." };
  },
};
