"""Store API keys, OAuth tokens, mobile credentials, or update PIN safely in the OS vault."""

from __future__ import annotations

import argparse
import getpass
import sys
from pathlib import Path

ROOT_DIR = Path(__file__).resolve().parent.parent
if str(ROOT_DIR) not in sys.path:
    sys.path.insert(0, str(ROOT_DIR))

from python.security.vault import SecretVault

SECRET_MAP = {
    "gemini": "gemini_api_key",
    "email": "email_oauth_token",
    "tiktok": "tiktok_oauth_token",
    "telegram_token": "telegram_bot_token",
    "telegram_chat_id": "telegram_allowed_chat_id",
    "calendar": "google_calendar_oauth_token",
    "mobile_token": "mobile_pwa_token",
}


def main() -> int:
    parser = argparse.ArgumentParser(description="Gerenciar segredos no cofre do sistema")
    parser.add_argument(
        "target",
        choices=[*SECRET_MAP.keys(), "pin"],
        help="Qual segredo cadastrar/atualizar",
    )
    parser.add_argument("--delete", action="store_true", help="Remove o segredo do cofre")
    args = parser.parse_args()

    vault = SecretVault()
    if args.target == "pin":
        pin = getpass.getpass("Novo PIN numérico (4-12 dígitos): ")
        vault.set_pin(pin)
        print("PIN atualizado no cofre do sistema.")
        return 0

    key_name = SECRET_MAP[args.target]
    if args.delete:
        vault.delete(key_name)
        print(f"Segredo '{key_name}' removido do cofre.")
        return 0

    value = getpass.getpass(f"Cole o valor para {key_name} (não aparece na tela): ").strip()
    if not value:
        print("Valor vazio, nada salvo.")
        return 1
    vault.set(key_name, value)
    print(f"Segredo '{key_name}' salvo com segurança no Windows Credential Manager.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
