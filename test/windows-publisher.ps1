$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot '../scripts/windows-publisher.ps1')

function Assert-Rejected([string[]]$States, [bool]$Configured) {
    try { Assert-ShibaPublisherStatus $States $Configured | Out-Null }
    catch { return }
    throw "Unexpected approval of $States, configured=$Configured"
}

foreach ($configured in $true, $false) {
    if ((Assert-ShibaPublisherStatus (@('Valid') * 3) $configured) -ne 'Valid') { throw 'Valid signatures rejected' }
    Assert-Rejected @('Valid','NotSigned','Valid') $configured
    Assert-Rejected @('Valid','Valid','HashMismatch') $configured
    Assert-Rejected (@('NotTrusted') * 3) $configured
    Assert-Rejected @('Valid','Valid') $configured
}
Assert-Rejected (@('NotSigned') * 3) $true
if ((Assert-ShibaPublisherStatus (@('NotSigned') * 3) $false) -ne 'NotSigned') { throw 'Unsigned release rejected' }
Write-Host 'Windows publisher policy passed (12 cases)'
