"""macOS implementation of OSAdapter."""

from __future__ import annotations

from python.os_layer.base import (
    VALID_WINDOW_ACTIONS,
    OSAdapter,
    OSResult,
    _collect_system_info,
    is_protected_process,
)

_MAC_FG_SCRIPT = (
    'tell application "System Events"\n'
    "set fp to first application process whose frontmost is true\n"
    "set pName to name of fp\n"
    'set wTitle to ""\n'
    "try\n"
    "set wTitle to name of front window of fp\n"
    "end try\n"
    'return pName & "|" & wTitle\n'
    "end tell"
)

_MAC_LIST_WINDOWS_SCRIPT = (
    'tell application "System Events" to get name of every application process whose background only is false'
)

_MAC_QUIT_SCRIPT = "on run argv\ntell application (item 1 of argv) to quit\nend run"


class MacOSAdapter(OSAdapter):
    """OS adapter for Apple macOS (Darwin)."""

    platform_name = "Darwin"

    def _normalize_keys(self, keys: tuple[str, ...]) -> list[str]:
        aliases = {
            "ctrl": "command",
            "control": "command",
            "cmd": "command",
            "super": "command",
            "win": "command",
            "meta": "command",
        }
        normalized: list[str] = []
        for key in keys:
            k = str(key).strip().lower()
            if k:
                normalized.append(aliases.get(k, k))
        return normalized

    def _get_foreground_window(self) -> tuple[str, str]:
        proc, err = self._safe_run(["osascript", "-e", _MAC_FG_SCRIPT], timeout=6.0)
        if err or proc is None or proc.returncode != 0:
            return "", ""
        out = (proc.stdout or "").strip()
        if not out:
            return "", ""
        if "|" in out:
            pname, title = out.split("|", 1)
            return pname.strip(), title.strip()
        return out, ""

    def open_app(self, target: str) -> OSResult:
        cleaned = str(target or "").strip()
        if not cleaned:
            return OSResult(ok=False, message="Aplicativo não informado.")
        args = {"target": cleaned}
        blocked = self._check_guardrails("open_app", args)
        if blocked is not None:
            return blocked
        proc, err = self._safe_run(["open", "-a", cleaned])
        if err:
            return self._audit_result("open_app", args, err)
        assert proc is not None
        if proc.returncode != 0:
            return self._audit_result("open_app", args, OSResult(ok=False, message=(proc.stderr or f"Não foi possível abrir '{cleaned}'.").strip()))
        return self._audit_result("open_app", args, OSResult(ok=True, message=f"Abrindo {cleaned}.", data={"target": cleaned}))

    def close_app(self, name: str) -> OSResult:
        cleaned = str(name or "").strip()
        if not cleaned:
            return OSResult(ok=False, message="Nome do aplicativo não informado.")
        args = {"target": cleaned}
        if is_protected_process(cleaned):
            return self._audit_result(
                "close_app",
                args,
                OSResult(
                    ok=False,
                    message=f"Auto-proteção: não posso fechar '{cleaned}'.",
                    data={"protected": True, "target": cleaned},
                ),
            )
        blocked = self._check_guardrails("close_app", args)
        if blocked is not None:
            return blocked

        proc, err = self._safe_run(["osascript", "-e", _MAC_QUIT_SCRIPT, cleaned])
        if err:
            return self._audit_result("close_app", args, err)
        assert proc is not None
        if proc.returncode != 0:
            return self._audit_result("close_app", args, OSResult(ok=False, message=(proc.stderr or f"Não foi possível encerrar '{cleaned}'.").strip()))
        return self._audit_result("close_app", args, OSResult(ok=True, message=f"Aplicativo '{cleaned}' encerrado.", data={"target": cleaned}))

    def list_windows(self) -> OSResult:
        proc, err = self._safe_run(["osascript", "-e", _MAC_LIST_WINDOWS_SCRIPT], timeout=8.0)
        if err:
            return err
        assert proc is not None
        if proc.returncode != 0:
            return OSResult(ok=False, message=(proc.stderr or "Erro ao listar janelas.").strip())

        raw = (proc.stdout or "").strip()
        items = [item.strip() for item in raw.split(",") if item.strip()]
        windows = [{"process": item, "title": item} for item in items]
        return OSResult(
            ok=True,
            message=f"{len(windows)} aplicativo(s) ativo(s).",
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

        hotkey_map: dict[str, tuple[str, ...]] = {
            "minimize": ("command", "m"),
            "switch": ("command", "tab"),
            "new_tab": ("ctrl", "t"),
            "close_tab": ("ctrl", "w"),
            "close_window": ("command", "shift", "w"),
        }
        if act in hotkey_map:
            res = self.press_hotkey(*hotkey_map[act])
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

        if act == "maximize":
            script = (
                'tell application "System Events" to tell (first application process whose frontmost is true) '
                'to set value of attribute "AXFullScreen" of window 1 to true'
            )
        elif act == "restore":
            script = (
                'tell application "System Events" to tell (first application process whose frontmost is true) '
                'to set value of attribute "AXFullScreen" of window 1 to false'
            )
        else:  # desktop
            script = 'tell application "System Events" to key code 103'

        proc, err = self._safe_run(["osascript", "-e", script])
        if err:
            return self._audit_result("window_action", args, err)
        assert proc is not None
        if proc.returncode != 0:
            return self._audit_result("window_action", args, OSResult(ok=False, message=(proc.stderr or f"Falha na ação '{act}'.").strip()))
        return self._audit_result("window_action", args, OSResult(ok=True, message=f"Ação '{act}' executada.", data={"action": act}))

    def open_folder(self, path: str) -> OSResult:
        cleaned = str(path or "").strip()
        if not cleaned:
            return OSResult(ok=False, message="Caminho da pasta não informado.")
        args = {"path": cleaned}
        blocked = self._check_guardrails("open_folder", args)
        if blocked is not None:
            return blocked
        proc, err = self._safe_run(["open", cleaned])
        if err:
            return self._audit_result("open_folder", args, err)
        assert proc is not None
        if proc.returncode != 0:
            return self._audit_result("open_folder", args, OSResult(ok=False, message=(proc.stderr or "Falha ao abrir pasta.").strip()))
        return self._audit_result("open_folder", args, OSResult(ok=True, message=f"Abrindo pasta {cleaned}.", data={"path": cleaned}))

    def get_system_info(self) -> OSResult:
        return OSResult(
            ok=True,
            message="Informações do sistema obtidas.",
            data=_collect_system_info("Darwin"),
        )
