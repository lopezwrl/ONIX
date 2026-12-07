"""Linux implementation of OSAdapter."""

from __future__ import annotations

from python.os_layer.base import (
    VALID_WINDOW_ACTIONS,
    OSAdapter,
    OSResult,
    _collect_system_info,
    is_protected_process,
)


class LinuxOSAdapter(OSAdapter):
    """OS adapter for Linux desktop environments (X11/Wayland)."""

    platform_name = "Linux"

    def _normalize_keys(self, keys: tuple[str, ...]) -> list[str]:
        aliases = {
            "control": "ctrl",
            "cmd": "ctrl",
            "command": "ctrl",
            "win": "super",
            "meta": "super",
        }
        normalized: list[str] = []
        for key in keys:
            k = str(key).strip().lower()
            if k:
                normalized.append(aliases.get(k, k))
        return normalized

    def _get_foreground_window(self) -> tuple[str, str]:
        proc, err = self._safe_run(["xdotool", "getactivewindow", "getwindowname"], timeout=5.0)
        if err or proc is None or proc.returncode != 0:
            return "", ""
        return "", (proc.stdout or "").strip()

    def open_app(self, target: str) -> OSResult:
        cleaned = str(target or "").strip()
        if not cleaned:
            return OSResult(ok=False, message="Aplicativo não informado.")
        args = {"target": cleaned}
        blocked = self._check_guardrails("open_app", args)
        if blocked is not None:
            return blocked

        proc, err = self._safe_run([cleaned])
        if err is not None:
            proc2, err2 = self._safe_run(
                ["xdg-open", cleaned],
                missing_hint="Instale 'xdg-utils' ou informe o executável.",
            )
            if err2 is not None:
                return self._audit_result("open_app", args, err2)
            proc = proc2

        assert proc is not None
        if proc.returncode != 0:
            return self._audit_result("open_app", args, OSResult(ok=False, message=(proc.stderr or f"Falha ao abrir '{cleaned}'.").strip()))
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

        proc, err = self._safe_run(["wmctrl", "-c", cleaned])
        if err is not None or (proc is not None and proc.returncode != 0):
            proc2, err2 = self._safe_run(
                ["pkill", "-x", cleaned],
                missing_hint="Instale 'wmctrl' ou 'procps'.",
            )
            if err2 is not None:
                return self._audit_result("close_app", args, err2)
            proc = proc2

        assert proc is not None
        if proc.returncode != 0:
            return self._audit_result("close_app", args, OSResult(ok=False, message=(proc.stderr or f"Não foi possível encerrar '{cleaned}'.").strip()))
        return self._audit_result("close_app", args, OSResult(ok=True, message=f"Aplicativo '{cleaned}' encerrado.", data={"target": cleaned}))

    def list_windows(self) -> OSResult:
        proc, err = self._safe_run(
            ["wmctrl", "-l"],
            timeout=8.0,
            missing_hint="Instale 'wmctrl' para listar janelas no Linux.",
        )
        if err:
            return err
        assert proc is not None
        if proc.returncode != 0:
            return OSResult(ok=False, message=(proc.stderr or "Erro ao listar janelas.").strip())

        windows: list[dict[str, str]] = []
        for raw_line in (proc.stdout or "").splitlines():
            line = raw_line.strip()
            if not line:
                continue
            parts = line.split(None, 3)
            win_id = parts[0] if len(parts) > 0 else ""
            host = parts[2] if len(parts) > 2 else ""
            title = parts[3] if len(parts) > 3 else ""
            windows.append({"id": win_id, "process": host, "title": title})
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

        hotkey_map: dict[str, tuple[str, ...]] = {
            "switch": ("alt", "tab"),
            "new_tab": ("ctrl", "t"),
            "close_tab": ("ctrl", "w"),
            "close_window": ("alt", "f4"),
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

        cmd_map: dict[str, tuple[list[str], tuple[str, ...]]] = {
            "minimize": (["xdotool", "getactivewindow", "windowminimize"], ("alt", "f9")),
            "maximize": (
                ["wmctrl", "-r", ":ACTIVE:", "-b", "add,maximized_vert,maximized_horz"],
                ("alt", "f10"),
            ),
            "restore": (
                ["wmctrl", "-r", ":ACTIVE:", "-b", "remove,maximized_vert,maximized_horz"],
                ("alt", "f5"),
            ),
            "desktop": (["wmctrl", "-k", "on"], ("ctrl", "alt", "d")),
        }
        cmd_args, fallback_keys = cmd_map[act]
        proc, err = self._safe_run(cmd_args)
        if err is None and proc is not None and proc.returncode == 0:
            return self._audit_result("window_action", args, OSResult(ok=True, message=f"Ação '{act}' executada.", data={"action": act}))

        res = self.press_hotkey(*fallback_keys)
        if not res.ok:
            return self._audit_result("window_action", args, err if err is not None else res)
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
        proc, err = self._safe_run(
            ["xdg-open", cleaned],
            missing_hint="Instale 'xdg-utils' (xdg-open) para abrir pastas.",
        )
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
            data=_collect_system_info("Linux"),
        )
