import { execFile } from "node:child_process";
import { execFileSafe, getExecFile, getPlatform, isProtectedTarget, tryExecChain } from "../src/os_helpers.js";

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

    const replies = {
      desktop: "Mostrando a área de trabalho.",
      switch: "Trocando de janela.",
      close_tab: "Aba fechada.",
      new_tab: "Nova aba aberta.",
      close_window: "Janela fechada.",
      close_all: "Fechei as outras janelas e mantive o Ônix aberto.",
      minimize: "Janela minimizada.",
    };

    const platform = getPlatform(ctx);
    if (platform !== "win32") {
      const execFn = getExecFile(ctx);

      if (platform === "darwin") {
        if (action === "close_tab" || action === "close_window") {
          const fgRes = await execFileSafe(
            "osascript",
            [
              "-e",
              'tell application "System Events" to get name of first application process whose frontmost is true',
            ],
            { timeout: 4000 },
            execFn
          );
          if (fgRes.ok && isProtectedTarget(fgRes.stdout)) {
            return { status: "ok", reply: `Não vou fechar minha própria janela, ${ctx.config?.profile?.owner_name || "Usuário"}.` };
          }
        }

        const macScripts = {
          desktop: 'tell application "System Events" to key code 103',
          switch: 'tell application "System Events" to key code 48 using {command down}',
          new_tab: 'tell application "System Events" to keystroke "t" using {command down}',
          close_tab: 'tell application "System Events" to keystroke "w" using {command down}',
          close_window: 'tell application "System Events" to keystroke "w" using {command down, shift down}',
          minimize: 'tell application "System Events" to keystroke "m" using {command down}',
          close_all: [
            'tell application "System Events"',
            "  set apps to name of every application process whose background only is false",
            "  repeat with appName in apps",
            '    if appName as text is not in {"Finder", "Terminal", "iTerm2", "Code", "Electron", "node", "Python"} then',
            "      try",
            "        tell application (appName as text) to quit",
            "      end try",
            "    end if",
            "  end repeat",
            "end tell",
          ].join("\n"),
        };

        const res = await execFileSafe("osascript", ["-e", macScripts[action] || macScripts.minimize], { timeout: 6000 }, execFn);
        if (!res.ok) {
          return {
            status: "error",
            reply: res.missing
              ? "Ferramenta 'osascript' não encontrada no macOS."
              : "Não consegui executar a ação de janela no macOS.",
          };
        }
        return { status: "ok", reply: replies[action] || "Feito." };
      }

      if (platform === "linux") {
        if (action === "close_tab" || action === "close_window") {
          const fgRes = await execFileSafe("xdotool", ["getactivewindow", "getwindowname"], { timeout: 4000 }, execFn);
          if (fgRes.ok && isProtectedTarget(fgRes.stdout)) {
            return { status: "ok", reply: `Não vou fechar minha própria janela, ${ctx.config?.profile?.owner_name || "Usuário"}.` };
          }
        }

        if (action === "close_all") {
          const listRes = await execFileSafe("wmctrl", ["-l"], { timeout: 5000 }, execFn);
          if (!listRes.ok) {
            return {
              status: "error",
              reply: listRes.missing
                ? "Para fechar outras janelas no Linux, instale 'wmctrl'."
                : "Não consegui listar as janelas no Linux.",
            };
          }
          const lines = listRes.stdout.split(/\r?\n/).filter(Boolean);
          for (const line of lines) {
            const parts = line.trim().split(/\s+/);
            const winId = parts[0];
            const title = parts.slice(3).join(" ");
            if (winId && !isProtectedTarget(title)) {
              await execFileSafe("wmctrl", ["-i", "-c", winId], { timeout: 3000 }, execFn);
            }
          }
          return { status: "ok", reply: replies.close_all };
        }

        const linuxChains = {
          desktop: [
            { cmd: "wmctrl", args: ["-k", "on"] },
            { cmd: "xdotool", args: ["key", "ctrl+alt+d"] },
          ],
          switch: [{ cmd: "xdotool", args: ["key", "alt+Tab"] }],
          new_tab: [{ cmd: "xdotool", args: ["key", "ctrl+t"] }],
          close_tab: [{ cmd: "xdotool", args: ["key", "ctrl+w"] }],
          close_window: [
            { cmd: "wmctrl", args: ["-c", ":ACTIVE:"] },
            { cmd: "xdotool", args: ["key", "alt+F4"] },
          ],
          minimize: [{ cmd: "xdotool", args: ["getactivewindow", "windowminimize"] }],
        };

        const res = await tryExecChain(linuxChains[action] || linuxChains.minimize, execFn);
        if (!res.ok) {
          return {
            status: "error",
            reply: res.allMissing
              ? "Para controlar janelas no Linux, instale 'xdotool' ou 'wmctrl'."
              : "Não consegui executar a ação de janela no Linux.",
          };
        }
        return { status: "ok", reply: replies[action] || "Feito." };
      }

      return { status: "error", reply: `Sistema operacional não suportado: ${platform}.` };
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
      return { status: "ok", reply: `Não vou fechar minha própria janela, ${ctx.config?.profile?.owner_name || "Usuário"}.` };
    }
    return { status: "ok", reply: replies[action] || "Feito." };
  },
};
