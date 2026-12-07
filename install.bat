@echo off
setlocal EnableExtensions

cd /d "%~dp0"
echo === Instalacao do Onix (Windows) ===

set "PYTHON_CMD="
where python >nul 2>&1
if not errorlevel 1 (
    python -c "import sys; raise SystemExit(0 if sys.version_info >= (3, 11) else 1)" >nul 2>&1
    if not errorlevel 1 set "PYTHON_CMD=python"
)

if "%PYTHON_CMD%"=="" (
    where py >nul 2>&1
    if not errorlevel 1 (
        py -3 -c "import sys; raise SystemExit(0 if sys.version_info >= (3, 11) else 1)" >nul 2>&1
        if not errorlevel 1 set "PYTHON_CMD=py -3"
    )
)

if "%PYTHON_CMD%"=="" (
    echo [ERRO] Python 3.11+ nao encontrado no PATH.
    echo        Instale em https://www.python.org/downloads/ marcando "Add Python to PATH".
    exit /b 1
)

where node >nul 2>&1
if errorlevel 1 (
    echo [ERRO] Node.js nao encontrado no PATH.
    echo        Instale o Node.js 20+ LTS em https://nodejs.org/.
    exit /b 1
)

where npm >nul 2>&1
if errorlevel 1 (
    echo [ERRO] npm nao encontrado no PATH.
    exit /b 1
)

if not exist "python\.venv\Scripts\python.exe" (
    echo [1/5] Criando ambiente virtual Python em python\.venv...
    %PYTHON_CMD% -m venv "python\.venv"
    if errorlevel 1 (
        echo [ERRO] Falha ao criar python\.venv.
        exit /b 1
    )
) else (
    echo [1/5] Ambiente virtual python\.venv ja existe ^(reutilizando^).
)

set "VENV_PY=python\.venv\Scripts\python.exe"

echo [2/5] Instalando dependencias Python de requirements.txt...
"%VENV_PY%" -m pip install --upgrade pip
if errorlevel 1 (
    echo [ERRO] Falha ao atualizar pip.
    exit /b 1
)
"%VENV_PY%" -m pip install -r requirements.txt
if errorlevel 1 (
    echo [ERRO] Falha ao instalar dependencias Python.
    exit /b 1
)

echo [3/5] Instalando navegador Chromium do Playwright...
"%VENV_PY%" -m playwright install chromium
if errorlevel 1 (
    echo [ERRO] Falha ao instalar Chromium do Playwright.
    exit /b 1
)

echo [4/5] Instalando dependencias Node.js em brain\...
call npm --prefix brain ci
if errorlevel 1 (
    echo [AVISO] npm ci falhou; tentando npm install...
    call npm --prefix brain install
    if errorlevel 1 (
        echo [ERRO] Falha ao instalar dependencias Node.js em brain\.
        exit /b 1
    )
)

echo [5/5] Verificando arquivo .env...
if not exist ".env" (
    if exist ".env.example" (
        copy /Y ".env.example" ".env" >nul
        echo       Arquivo .env criado a partir de .env.example.
        echo       Preencha GEMINI_API_KEY no arquivo .env quando desejar usar o Gemini.
    )
) else (
    echo       Arquivo .env ja existe ^(preservado^).
)

echo.
echo === Executando diagnostico ^(doctor.py^) ===
"%VENV_PY%" doctor.py
if errorlevel 1 (
    echo.
    echo [AVISO] Setup concluido, mas o diagnostico apontou pendencias acima.
    echo         Veja os detalhes em logs\doctor.log.
) else (
    echo.
    echo [OK] Instalacao e diagnostico concluidos com sucesso!
)

exit /b 0
