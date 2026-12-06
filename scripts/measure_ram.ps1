param(
    [int]$WaitSeconds = 3,
    [switch]$EphemeralKeys
)

$ErrorActionPreference = "Stop"
$RepoRoot = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path
$PythonExe = Join-Path $RepoRoot "python\.venv\Scripts\python.exe"
$MainPy = Join-Path $RepoRoot "python\main.py"

$ArgsList = @($MainPy, "--auto-exit", $WaitSeconds, "--print-ram")
if ($EphemeralKeys) {
    $ArgsList += "--ephemeral-keys"
}

& $PythonExe @ArgsList
if ($LASTEXITCODE -ne 0) {
    throw "Falha ao executar medicao de RAM (ExitCode=$LASTEXITCODE)"
}
