param(
    [switch]$Install,
    [switch]$Uninstall,
    [switch]$Status,
    [switch]$StartNow
)

$ErrorActionPreference = "Stop"

$RegPath = "HKCU:\Software\Microsoft\Windows\CurrentVersion\Run"
$ValueName = "AssistenteVozPersonal"
$RepoRoot = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path
$PythonW = Join-Path $RepoRoot "python\.venv\Scripts\pythonw.exe"
$MainPy = Join-Path $RepoRoot "python\main.py"

if ($Install) {
    if (-not (Test-Path $PythonW)) {
        throw "pythonw.exe nao encontrado em $PythonW"
    }
    if (-not (Test-Path $MainPy)) {
        throw "main.py nao encontrado em $MainPy"
    }
    $Cmd = "`"$PythonW`" `"$MainPy`""
    Set-ItemProperty -Path $RegPath -Name $ValueName -Value $Cmd
    Write-Output "Autostart instalado: $Cmd"
    if ($StartNow) {
        Start-Process -FilePath $PythonW -ArgumentList "`"$MainPy`"" -WorkingDirectory $RepoRoot
        Write-Output "Ônix iniciado em segundo plano."
    }
    exit 0
}

if ($StartNow) {
    Start-Process -FilePath $PythonW -ArgumentList "`"$MainPy`"" -WorkingDirectory $RepoRoot
    Write-Output "Ônix iniciado em segundo plano."
    exit 0
}

if ($Uninstall) {
    if (Get-ItemProperty -Path $RegPath -Name $ValueName -ErrorAction SilentlyContinue) {
        Remove-ItemProperty -Path $RegPath -Name $ValueName
        Write-Output "Autostart removido."
    } else {
        Write-Output "Autostart nao estava configurado."
    }
    exit 0
}

$Current = Get-ItemProperty -Path $RegPath -Name $ValueName -ErrorAction SilentlyContinue
if ($Current -and $Current.$ValueName) {
    Write-Output "Ativo: $($Current.$ValueName)"
} else {
    Write-Output "Inativo"
}
