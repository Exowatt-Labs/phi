param(
    [Parameter(Mandatory=$true)][string]$Template,
    [Parameter(Mandatory=$true)][string]$Evidence
)
$ErrorActionPreference='Stop'
if (-not [Environment]::Is64BitProcess) { throw 'Use 64-bit PowerShell.' }
if (Test-Path -LiteralPath $Evidence) { throw 'Use a new evidence folder.' }
$entry=Get-ItemProperty -LiteralPath 'HKLM:\SOFTWARE\Exowatt\Phi'
if ($entry.Product -cne 'exowatt-phi-windows-v1') { throw 'Install Phi on this test seat first.' }
$version=[Version]$entry.Version
$manifest=Get-Content -LiteralPath (Join-Path $entry.CurrentRoot 'install-manifest.json') -Raw | ConvertFrom-Json
$commit=[string]$manifest.sourceCommit
if ($commit -cnotmatch '^[a-f0-9]{40}$') { throw 'Installed package identity is invalid.' }
$source=Get-Content -LiteralPath $Template -Raw
if (($source.Split(@('__PHI_MINIMUM_VERSION__'),[StringSplitOptions]::None).Count -ne 2) -or
    ($source.Split(@('__PHI_PACKAGE_COMMIT__'),[StringSplitOptions]::None).Count -ne 2)) {
    throw 'Unexpected detection template.'
}
$newer='{0}.{1}.{2}' -f $version.Major,$version.Minor,($version.Build+1)
$wrong=if($commit -eq ('a'*40)){'b'*40}else{'a'*40}
$cases=@(
    @{name='older_minimum';minimum='0.0.0';commit=$commit;expected=0},
    @{name='same_package';minimum=$entry.Version;commit=$commit;expected=0},
    @{name='newer_required';minimum=$newer;commit=$commit;expected=1},
    @{name='different_package';minimum=$entry.Version;commit=$wrong;expected=1},
    @{name='unrendered_template';minimum='__PHI_MINIMUM_VERSION__';commit='__PHI_PACKAGE_COMMIT__';expected=1}
)
New-Item -ItemType Directory -Path $Evidence | Out-Null
$checks=[ordered]@{}
foreach($case in $cases) {
    $file=Join-Path $Evidence ($case.name+'.ps1')
    $source.Replace('__PHI_MINIMUM_VERSION__',$case.minimum).Replace('__PHI_PACKAGE_COMMIT__',$case.commit) |
        Set-Content -LiteralPath $file -Encoding UTF8
    $shell=Join-Path $env:WINDIR 'System32\WindowsPowerShell\v1.0\powershell.exe'
    $process=Start-Process -FilePath $shell -ArgumentList ('-NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "'+$file+'"') -PassThru -WindowStyle Hidden
    if (-not $process.WaitForExit(65000)) {
        try { $process.Kill() } catch { }
        throw 'Detection process timed out.'
    }
    $checks[$case.name]=[ordered]@{exit=$process.ExitCode;expected=$case.expected;passed=($process.ExitCode -eq $case.expected)}
}
$passed=@($checks.Values | Where-Object { -not $_.passed }).Count -eq 0
$result=[ordered]@{utc=[DateTime]::UtcNow.ToString('o');passed=$passed;installedVersion=$entry.Version;checks=$checks;production_ready=$false}
$result | ConvertTo-Json -Depth 5 | Set-Content -LiteralPath (Join-Path $Evidence 'mdm-detection-result.json') -Encoding UTF8
$result | ConvertTo-Json -Depth 5
if (-not $passed) { exit 1 }
