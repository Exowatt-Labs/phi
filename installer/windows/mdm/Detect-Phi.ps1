$MinimumVersion='__PHI_MINIMUM_VERSION__'
$PackageCommit='__PHI_PACKAGE_COMMIT__'
$ErrorActionPreference='Stop'
try {
    if (-not [Environment]::Is64BitProcess) { exit 1 }
    $entry=Get-ItemProperty -LiteralPath 'HKLM:\SOFTWARE\Exowatt\Phi'
    if ($entry.Product -cne 'exowatt-phi-windows-v1' -or $entry.Version -notmatch '^\d+\.\d+\.\d+$') { exit 1 }
    if ([Version]$entry.Version -lt [Version]$MinimumVersion) { exit 1 }
    $expected=Join-Path $env:ProgramFiles ('Exowatt\Phi\versions\'+$entry.Version)
    if ([IO.Path]::GetFullPath($entry.CurrentRoot) -ine $expected) { exit 1 }
    if ([Version]$entry.Version -eq [Version]$MinimumVersion) {
        $manifest=Get-Content -LiteralPath (Join-Path $expected 'install-manifest.json') -Raw | ConvertFrom-Json
        if ($manifest.sourceCommit -cne $PackageCommit) { exit 1 }
    }
    $exe=Join-Path $expected 'PhiSetup.exe'
    if (-not (Test-Path -LiteralPath $exe -PathType Leaf)) { exit 1 }
    $process=Start-Process -FilePath $exe -ArgumentList ('--detect-installed "'+$expected+'"') -PassThru -WindowStyle Hidden
    if (-not $process.WaitForExit(55000)) { try {$process.Kill()}catch{}; exit 1 }
    if ($process.ExitCode -ne 0) { exit 1 }
    Write-Output ('Installed: Phi for Windows '+$entry.Version)
    exit 0
} catch { exit 1 }
