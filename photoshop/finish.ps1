param(
    [Parameter(Mandatory)][string]$Job,
    [ValidateRange(0,100)][int]$Mix = 58,
    [ValidateRange(1,100)][int]$Edges = 29,
    [switch]$Lift
)
$ErrorActionPreference = 'Stop'
$dir = (Get-Item -LiteralPath $Job).FullName
foreach ($name in 'source.tif','smooth.png','edges.png','ready.json') {
    if (-not (Test-Path -LiteralPath (Join-Path $dir $name) -PathType Leaf)) { throw "Missing $name" }
}
foreach ($name in 'natural.psd','natural.jpg') {
    if (Test-Path -LiteralPath (Join-Path $dir $name)) { throw "Output exists: $name" }
}
$options = @{path=$dir.Replace('\','/'); mix=$Mix; edges=$Edges; lift=$Lift.IsPresent} | ConvertTo-Json -Compress
$script = Get-Content -LiteralPath (Join-Path $PSScriptRoot 'finish.jsx') -Raw -Encoding UTF8
$ps = New-Object -ComObject Photoshop.Application
$ps.DoJavaScript($script.Replace('__OPTIONS__', $options))
foreach ($name in 'natural.psd','natural.jpg') {
    if ((Get-Item -LiteralPath (Join-Path $dir $name)).Length -eq 0) { throw "Empty $name" }
}
