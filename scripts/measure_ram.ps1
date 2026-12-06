param(
    [int]$WaitSeconds = 3
)

$ErrorActionPreference = "Stop"
$RepoRoot = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path
$PythonExe = Join-Path $RepoRoot "python\.venv\Scripts\python.exe"
$MainPy = Join-Path $RepoRoot "python\main.py"

& $PythonExe $MainPy --auto-exit $WaitSeconds --print-ram
if ($LASTEXITCODE -ne 0) {
    throw "Falha ao executar medicao de RAM (ExitCode=$LASTEXITCODE)"
}
