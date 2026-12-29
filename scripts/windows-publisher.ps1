# Invoked by the Windows packaging job after electron-builder finishes.
function Assert-ShibaPublisherStatus {
    param(
        [Parameter(Mandatory)][string[]]$Statuses,
        [Parameter(Mandatory)][bool]$SigningConfigured
    )

    if ($Statuses.Count -ne 3) { throw 'Expected Setup, Portable and the installed application' }
    $states = @($Statuses | Sort-Object -Unique)
    if ($states.Count -eq 1 -and $states[0] -eq 'Valid') { return 'Valid' }
    if (!$SigningConfigured -and $states.Count -eq 1 -and $states[0] -eq 'NotSigned') {
        return 'NotSigned'
    }
    throw "Windows publisher verification failed (configured=$SigningConfigured, signatures=$($Statuses -join ', '))"
}

function Test-ShibaPublisher {
    param(
        [Parameter(Mandatory)][string]$Directory,
        [Parameter(Mandatory)][bool]$SigningConfigured
    )

    $files = @(Get-ChildItem -LiteralPath $Directory -Filter '*.exe' -File -ErrorAction Stop)
    if ($files.Count -ne 2) { throw 'Expected installer and portable executable' }
    $files += Get-Item -LiteralPath (Join-Path $Directory 'win-unpacked/ShibaRAW.exe') -ErrorAction Stop
    $states = foreach ($file in $files) {
        $signature = Get-AuthenticodeSignature -LiteralPath $file.FullName -ErrorAction Stop
        Write-Host "$($file.Name) Authenticode = $($signature.Status)"
        [string]$signature.Status
    }
    Assert-ShibaPublisherStatus -Statuses $states -SigningConfigured $SigningConfigured
}
