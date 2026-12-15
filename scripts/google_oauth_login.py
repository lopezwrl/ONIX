"""Official Google OAuth 2.0 Desktop (loopback + PKCE) login helper for Gmail & Calendar/Tasks."""

from __future__ import annotations

import argparse
import base64
import getpass
import hashlib
import http.server
import json
import os
import secrets
import sys
import threading
import urllib.parse
import urllib.request
import webbrowser
from pathlib import Path

ROOT_DIR = Path(__file__).resolve().parent.parent
if str(ROOT_DIR) not in sys.path:
    sys.path.insert(0, str(ROOT_DIR))

from python.security.vault import SecretVault

SCOPE_PRESETS = {
    "email": [
        "https://www.googleapis.com/auth/gmail.readonly",
        "https://www.googleapis.com/auth/gmail.send",
    ],
    "calendar": [
        "https://www.googleapis.com/auth/calendar.events",
        "https://www.googleapis.com/auth/tasks",
    ],
    "all": [
        "https://www.googleapis.com/auth/gmail.readonly",
        "https://www.googleapis.com/auth/gmail.send",
        "https://www.googleapis.com/auth/calendar.events",
        "https://www.googleapis.com/auth/tasks",
    ],
}


def build_pkce_pair() -> tuple[str, str]:
    verifier = base64.urlsafe_b64encode(os.urandom(32)).rstrip(b"=").decode("ascii")
    digest = hashlib.sha256(verifier.encode("ascii")).digest()
    challenge = base64.urlsafe_b64encode(digest).rstrip(b"=").decode("ascii")
    return verifier, challenge


def exchange_code_for_tokens(
    *,
    code: str,
    code_verifier: str,
    client_id: str,
    client_secret: str,
    redirect_uri: str,
) -> dict:
    payload = urllib.parse.urlencode(
        {
            "code": code,
            "client_id": client_id,
            "client_secret": client_secret,
            "redirect_uri": redirect_uri,
            "code_verifier": code_verifier,
            "grant_type": "authorization_code",
        }
    ).encode("utf-8")
    req = urllib.request.Request(
        "https://oauth2.googleapis.com/token",
        data=payload,
        headers={"Content-Type": "application/x-www-form-urlencoded"},
        method="POST",
    )
    with urllib.request.urlopen(req, timeout=15) as resp:
        return json.loads(resp.read().decode("utf-8"))


def refresh_access_token(vault: SecretVault) -> str | None:
    """Refresh stored Google OAuth access token using stored refresh_token if available."""
    raw_cfg = vault.get("google_oauth_client_json")
    refresh_tok = vault.get("google_oauth_refresh_token")
    if not raw_cfg or not refresh_tok:
        return None
    try:
        cfg = json.loads(raw_cfg)
        payload = urllib.parse.urlencode(
            {
                "client_id": cfg["client_id"],
                "client_secret": cfg["client_secret"],
                "refresh_token": refresh_tok,
                "grant_type": "refresh_token",
            }
        ).encode("utf-8")
        req = urllib.request.Request(
            "https://oauth2.googleapis.com/token",
            data=payload,
            headers={"Content-Type": "application/x-www-form-urlencoded"},
            method="POST",
        )
        with urllib.request.urlopen(req, timeout=4) as resp:
            data = json.loads(resp.read().decode("utf-8"))
        access_tok = data.get("access_token")
        if access_tok:
            vault.set("email_oauth_token", access_tok)
            vault.set("google_calendar_oauth_token", access_tok)
            return str(access_tok)
    except Exception:
        return None
    return None


def _load_client_credentials(vault: SecretVault, json_path: str | None, auto_find: bool = False) -> tuple[str, str]:
    if auto_find and not json_path:
        downloads = Path.home() / "Downloads"
        matches = sorted(downloads.glob("client_secret_*.json"), key=lambda p: p.stat().st_mtime, reverse=True)
        if matches:
            json_path = str(matches[0])
            print(f"Usando credencial encontrada em: {json_path}")

    if json_path:
        raw = json.loads(Path(json_path).read_text(encoding="utf-8"))
        section = raw.get("installed") or raw.get("web") or raw
        cid = str(section["client_id"]).strip()
        csec = str(section.get("client_secret", "")).strip()
        vault.set("google_oauth_client_json", json.dumps({"client_id": cid, "client_secret": csec}))
        return cid, csec

    existing = vault.get("google_oauth_client_json")
    if existing:
        parsed = json.loads(existing)
        return parsed["client_id"], parsed["client_secret"]

    print("No Google Cloud Console: APIs e Serviços -> Credenciais -> Criar credenciais -> ID do cliente OAuth (App para computador).")
    cid = input("Cole o Client ID: ").strip()
    csec = getpass.getpass("Cole o Client Secret (não aparece na tela): ").strip()
    vault.set("google_oauth_client_json", json.dumps({"client_id": cid, "client_secret": csec}))
    return cid, csec


def main() -> int:
    parser = argparse.ArgumentParser(description="Login oficial Google OAuth 2.0 para Gmail e Agenda")
    parser.add_argument("--service", choices=["email", "calendar", "all"], default="all")
    parser.add_argument("--client-json", help="Caminho opcional do arquivo client_secret_*.json baixado do Google Cloud")
    parser.add_argument("--auto", action="store_true", help="Busca automaticamente client_secret_*.json em Downloads")
    args = parser.parse_args()

    vault = SecretVault()
    client_id, client_secret = _load_client_credentials(vault, args.client_json, auto_find=args.auto)
    verifier, challenge = build_pkce_pair()
    state = secrets.token_hex(16)
    result_box: dict[str, str] = {}
    done = threading.Event()

    class _CallbackHandler(http.server.BaseHTTPRequestHandler):
        def do_GET(self) -> None:
            parsed = urllib.parse.urlparse(self.path)
            qs = urllib.parse.parse_qs(parsed.query)
            if qs.get("state", [""])[0] == state and "code" in qs:
                result_box["code"] = qs["code"][0]
                msg = b"<h2>Autorizado com sucesso! Pode fechar esta aba e voltar ao terminal.</h2>"
                self.send_response(200)
            else:
                result_box["error"] = qs.get("error", ["cancelled"])[0]
                msg = b"<h2>Autorizacao cancelada ou falhou.</h2>"
                self.send_response(400)
            self.send_header("Content-Type", "text/html; charset=utf-8")
            self.end_headers()
            self.wfile.write(msg)
            done.set()

        def log_message(self, format: str, *a: object) -> None:
            del format, a

    server = http.server.HTTPServer(("127.0.0.1", 0), _CallbackHandler)
    port = server.server_address[1]
    redirect_uri = f"http://127.0.0.1:{port}/callback"

    threading.Thread(target=server.serve_forever, daemon=True).start()
    try:
        scopes = " ".join(SCOPE_PRESETS[args.service])
        auth_url = "https://accounts.google.com/o/oauth2/v2/auth?" + urllib.parse.urlencode(
            {
                "client_id": client_id,
                "redirect_uri": redirect_uri,
                "response_type": "code",
                "scope": scopes,
                "state": state,
                "code_challenge": challenge,
                "code_challenge_method": "S256",
                "access_type": "offline",
                "prompt": "consent",
            }
        )
        print("Abrindo navegador para login oficial do Google...")
        webbrowser.open(auth_url)
        if not done.wait(timeout=180):
            print("Tempo esgotado aguardando autorização no navegador.")
            return 1
        if "code" not in result_box:
            print("Autorização não concluída:", result_box.get("error"))
            return 1

        tokens = exchange_code_for_tokens(
            code=result_box["code"],
            code_verifier=verifier,
            client_id=client_id,
            client_secret=client_secret,
            redirect_uri=redirect_uri,
        )
        access_tok = tokens.get("access_token", "")
        refresh_tok = tokens.get("refresh_token", "")
        if not access_tok:
            print("Erro: Google não retornou access_token.")
            return 1

        if args.service in ("email", "all"):
            vault.set("email_oauth_token", access_tok)
        if args.service in ("calendar", "all"):
            vault.set("google_calendar_oauth_token", access_tok)
        if refresh_tok:
            vault.set("google_oauth_refresh_token", refresh_tok)
        print("Tokens OAuth salvos com segurança no Windows Credential Manager!")
        return 0
    finally:
        server.shutdown()
        server.server_close()


if __name__ == "__main__":
    raise SystemExit(main())
