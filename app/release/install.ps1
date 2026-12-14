[CmdletBinding()]
param(
    [string]$InstallerPath,
    [switch]$VerifyOnly
)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$version = '{{version}}'
$expected = '{{sha256}}'
if ($version -notmatch '^\d+\.\d+\.\d+$' -or $expected -notmatch '^[0-9a-f]{64}$') {
    throw 'Use install.ps1 from the published Octopus OS release.'
}
if ($env:OS -ne 'Windows_NT' -or ($env:PROCESSOR_ARCHITECTURE -ne 'AMD64' -and $env:PROCESSOR_ARCHITEW6432 -ne 'AMD64')) {
    throw 'The Octopus desktop installer requires Windows x64.'
}

$name = "Octopus-$version-windows-x64-setup.exe"
$download = $null
try {
    if (!$InstallerPath) {
        $url = "https://github.com/miuuyy/Octopus-SI-OS/releases/download/v$version/$name"
        $directory = Join-Path ([IO.Path]::GetTempPath()) ([guid]::NewGuid().ToString())
        $download = New-Item -ItemType Directory -Path $directory
        $InstallerPath = Join-Path $download.FullName $name
        Write-Output "Downloading $name"
        Invoke-WebRequest -UseBasicParsing -Uri $url -OutFile $InstallerPath
    }
    $installer = Get-Item -LiteralPath $InstallerPath
    if ($installer -isnot [IO.FileInfo] -or $installer.Extension -ne '.exe') {
        throw "Expected the Windows installer $name."
    }
    $stream = [IO.File]::Open($installer.FullName, 'Open', 'Read', 'Read')
    try {
        $actual = (Get-FileHash -InputStream $stream -Algorithm SHA256).Hash
        if ($actual -ne $expected) {
            throw "SHA-256 mismatch for $name. Download the installer and script from the same release."
        }
        Write-Output "Verified $name (SHA-256 $actual)"
        if ($VerifyOnly) { return }
        if (Get-Process -Name Octopus -ErrorAction SilentlyContinue) {
            throw 'Quit Octopus and stop the runtime with octopus down before installing.'
        }
        $setup = Start-Process -FilePath $installer.FullName -PassThru
        $setup.WaitForExit()
        if ($setup.ExitCode -ne 0) { throw "Octopus Setup exited with code $($setup.ExitCode)." }
    } finally {
        $stream.Dispose()
    }
} finally {
    if ($download) { Remove-Item -LiteralPath $download.FullName -Recurse -Force }
}
