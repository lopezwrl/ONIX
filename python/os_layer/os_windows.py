"""Windows implementation of OSAdapter."""

from __future__ import annotations

import os

from python.os_layer.base import (
    VALID_WINDOW_ACTIONS,
    OSAdapter,
    OSResult,
    _base_env_with,
    _collect_system_info,
    is_protected_process,
)

_WIN_FG_WINDOW_PS = (
    "Add-Type -Namespace Win32 -Name fg -MemberDefinition "
    "'[DllImport(\"user32.dll\")] public static extern IntPtr GetForegroundWindow(); "
    "[DllImport(\"user32.dll\")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);'; "
    "$h = [Win32.fg]::GetForegroundWindow(); "
    "$pId = 0; [void][Win32.fg]::GetWindowThreadProcessId($h, [ref]$pId); "
    "$p = Get-Process -Id $pId -ErrorAction SilentlyContinue; "
    "if ($p) { Write-Output \"$($p.ProcessName)|$($p.MainWindowTitle)\" }"
)

_WIN_LIST_WINDOWS_PS = (
    "Get-Process | Where-Object { $_.MainWindowHandle -ne 0 } | "
    "ForEach-Object { \"$($_.ProcessName)|$($_.MainWindowTitle)\" }"
)

_WIN_ACTION_HOTKEYS: dict[str, tuple[str, ...]] = {
    "minimize": ("win", "down"),
    "maximize": ("win", "up"),
    "restore": ("win", "shift", "m"),
    "switch": ("alt", "tab"),
    "desktop": ("win", "d"),
    "new_tab": ("ctrl", "t"),
    "close_tab": ("ctrl", "w"),
    "close_window": ("alt", "f4"),
}


class WindowsOSAdapter(OSAdapter):
    """OS adapter for Microsoft Windows."""

    platform_name = "Windows"

    def _get_foreground_window(self) -> tuple[str, str]:
        proc, err = self._safe_run(
            ["powershell.exe", "-NoProfile", "-WindowStyle", "Hidden", "-Command", _WIN_FG_WINDOW_PS],
            timeout=6.0,
        )
        if err or proc is None or proc.returncode != 0:
            return "", ""
        line = (proc.stdout or "").strip().splitlines()
        if not line:
            return "", ""
        parts = line[0].split("|", 1)
        proc_name = parts[0].strip()
        title = parts[1].strip() if len(parts) > 1 else ""
        return proc_name, title

    def open_app(self, target: str) -> OSResult:
        cleaned = str(target or "").strip()
        if not cleaned:
            return OSResult(ok=False, message="Aplicativo não informado.")
        args = {"target": cleaned}
        blocked = self._check_guardrails("open_app", args)
        if blocked is not None:
            return blocked

        lower = cleaned.lower()
        if lower.startswith("shell:") or lower.endswith(".lnk"):
            proc, err = self._safe_run(["explorer.exe", cleaned])
            if err:
                return self._audit_result("open_app", args, err)
            if proc is not None and proc.returncode not in (0, 1):
                res = OSResult(ok=False, message=(proc.stderr or "Falha ao abrir aplicativo.").strip())
                return self._audit_result("open_app", args, res)
            return self._audit_result("open_app", args, OSResult(ok=True, message=f"Abrindo {cleaned}.", data={"target": cleaned}))

        proc, err = self._safe_run(
            [
                "powershell.exe",
                "-NoProfile",
                "-WindowStyle",
                "Hidden",
                "-Command",
                "Start-Process -FilePath $env:ONIX_TARGET",
            ],
            env=_base_env_with({"ONIX_TARGET": cleaned}),
        )
        if err:
            return self._audit_result("open_app", args, err)
        assert proc is not None
        if proc.returncode != 0:
            detail = (proc.stderr or proc.stdout or "Falha ao iniciar aplicativo.").strip()
            return self._audit_result("open_app", args, OSResult(ok=False, message=detail))
        return self._audit_result("open_app", args, OSResult(ok=True, message=f"Abrindo {cleaned}.", data={"target": cleaned}))

    def close_app(self, name: str) -> OSResult:
        cleaned = str(name or "").strip()
        if not cleaned:
            return OSResult(ok=False, message="Nome do aplicativo não informado.")
        args = {"target": cleaned}
        if is_protected_process(cleaned):
            res = OSResult(
                ok=False,
                message=f"Auto-proteção: não posso fechar '{cleaned}'.",
                data={"protected": True, "target": cleaned},
            )
            return self._audit_result("close_app", args, res)
        blocked = self._check_guardrails("close_app", args)
        if blocked is not None:
            return blocked

        exe_name = os.path.basename(cleaned)
        if not exe_name.lower().endswith(".exe"):
            exe_name = f"{exe_name}.exe"

        proc, err = self._safe_run(["taskkill", "/IM", exe_name, "/F"])
        if err:
            return self._audit_result("close_app", args, err)
        assert proc is not None
        if proc.returncode != 0:
            detail = (proc.stderr or proc.stdout or f"Não foi possível encerrar '{exe_name}'.").strip()
            return self._audit_result("close_app", args, OSResult(ok=False, message=detail))
        return self._audit_result("close_app", args, OSResult(ok=True, message=f"Aplicativo '{exe_name}' encerrado.", data={"target": exe_name}))

    def list_windows(self) -> OSResult:
        proc, err = self._safe_run(
            ["powershell.exe", "-NoProfile", "-WindowStyle", "Hidden", "-Command", _WIN_LIST_WINDOWS_PS],
            timeout=8.0,
        )
        if err:
            return err
        assert proc is not None
        if proc.returncode != 0:
            return OSResult(ok=False, message=(proc.stderr or "Erro ao listar janelas.").strip())

        windows: list[dict[str, str]] = []
        for raw_line in (proc.stdout or "").splitlines():
            line = raw_line.strip()
            if not line or "|" not in line:
                continue
            proc_name, title = line.split("|", 1)
            windows.append({"process": proc_name.strip(), "title": title.strip()})
        return OSResult(
            ok=True,
            message=f"{len(windows)} janela(s) encontrada(s).",
            data={"windows": windows},
        )

    def window_action(self, action: str) -> OSResult:
        act = str(action or "").strip().lower()
        if act not in VALID_WINDOW_ACTIONS:
            return OSResult(ok=False, message=f"Ação de janela não suportada: {action}")
        args = {"action": act}
        blocked = self._check_guardrails("window_action", args)
        if blocked is not None:
            return blocked

        guarded = self._check_window_protection(act, self._get_foreground_window)
        if guarded is not None:
            return self._audit_result("window_action", args, guarded)

        keys = _WIN_ACTION_HOTKEYS[act]
        res = self.press_hotkey(*keys)
        if not res.ok:
            return self._audit_result("window_action", args, res)
        return self._audit_result(
            "window_action",
            args,
            OSResult(
                ok=True,
                message=f"Ação '{act}' executada.",
                data={"action": act, **(res.data or {})},
            ),
        )

    def open_folder(self, path: str) -> OSResult:
        cleaned = str(path or "").strip()
        if not cleaned:
            return OSResult(ok=False, message="Caminho da pasta não informado.")
        args = {"path": cleaned}
        blocked = self._check_guardrails("open_folder", args)
        if blocked is not None:
            return blocked
        proc, err = self._safe_run(["explorer.exe", cleaned])
        if err:
            return self._audit_result("open_folder", args, err)
        assert proc is not None
        if proc.returncode not in (0, 1):
            return self._audit_result("open_folder", args, OSResult(ok=False, message=(proc.stderr or "Falha ao abrir pasta.").strip()))
        return self._audit_result("open_folder", args, OSResult(ok=True, message=f"Abrindo pasta {cleaned}.", data={"path": cleaned}))

    def get_system_info(self) -> OSResult:
        return OSResult(
            ok=True,
            message="Informações do sistema obtidas.",
            data=_collect_system_info("Windows"),
        )
