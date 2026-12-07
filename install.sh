#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")"
echo "=== Instalacao do Onix (macOS / Linux) ==="

PYTHON_CMD=""
for candidate in python3.12 python3.11 python3 python; do
    if command -v "$candidate" >/dev/null 2>&1; then
        if "$candidate" -c 'import sys; raise SystemExit(0 if sys.version_info >= (3, 11) else 1)' >/dev/null 2>&1; then
            PYTHON_CMD="$candidate"
            break
        fi
    fi
done

if [ -z "$PYTHON_CMD" ]; then
    echo "[ERRO] Python 3.11+ nao encontrado no PATH."
    echo "       Instale Python 3.11 ou 3.12 antes de continuar."
    exit 1
fi

if ! command -v node >/dev/null 2>&1 || ! command -v npm >/dev/null 2>&1; then
    echo "[ERRO] Node.js e npm sao obrigatorios (recomendado Node 20+ LTS)."
    echo "       Instale em https://nodejs.org/."
    exit 1
fi

if [ ! -x "python/.venv/bin/python" ]; then
    echo "[1/5] Criando ambiente virtual Python em python/.venv..."
    "$PYTHON_CMD" -m venv "python/.venv"
else
    echo "[1/5] Ambiente virtual python/.venv ja existe (reutilizando)."
fi

VENV_PY="python/.venv/bin/python"

echo "[2/5] Instalando dependencias Python de requirements.txt..."
"$VENV_PY" -m pip install --upgrade pip
"$VENV_PY" -m pip install -r requirements.txt

echo "[3/5] Instalando navegador Chromium do Playwright..."
"$VENV_PY" -m playwright install chromium

echo "[4/5] Instalando dependencias Node.js em brain/..."
if ! npm --prefix brain ci; then
    echo "[AVISO] npm ci falhou; tentando npm install..."
    npm --prefix brain install
fi

echo "[5/5] Verificando arquivo .env..."
if [ ! -f ".env" ]; then
    if [ -f ".env.example" ]; then
        cp ".env.example" ".env"
        echo "      Arquivo .env criado a partir de .env.example."
        echo "      Preencha GEMINI_API_KEY no arquivo .env quando desejar usar o Gemini."
    fi
else
    echo "      Arquivo .env ja existe (preservado)."
fi

echo ""
echo "=== Executando diagnostico (doctor.py) ==="
if ! "$VENV_PY" doctor.py; then
    echo ""
    echo "[AVISO] Setup concluido, mas o diagnostico apontou pendencias acima."
    echo "        Veja os detalhes em logs/doctor.log."
else
    echo ""
    echo "[OK] Instalacao e diagnostico concluidos com sucesso!"
fi
