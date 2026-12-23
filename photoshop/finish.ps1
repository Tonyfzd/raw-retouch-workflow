param(
    [Parameter(Mandatory)][string]$Job,
    [ValidateRange(0,100)][int]$Mix = 58,
    [ValidateRange(1,100)][int]$Edges = 29,
    [switch]$Lift,
    [switch]$ReturnTiff,
    [switch]$HasMask
)
$ErrorActionPreference = 'Stop'
$dir = (Get-Item -LiteralPath $Job).FullName
$required = @('source.tif','smooth.png','edges.png','ready.json')
if ($HasMask.IsPresent) { $required += 'subject-mask.png' }
foreach ($name in $required) {
    if (-not (Test-Path -LiteralPath (Join-Path $dir $name) -PathType Leaf)) { throw "Missing $name" }
}
$outputs = @('natural.psd','natural.jpg')
if ($ReturnTiff.IsPresent) { $outputs += 'natural.tif' }
foreach ($name in $outputs) {
    if (Test-Path -LiteralPath (Join-Path $dir $name)) { throw "Output exists: $name" }
}
$options = @{path=$dir.Replace('\','/'); mix=$Mix; edges=$Edges; lift=$Lift.IsPresent; returnTiff=$ReturnTiff.IsPresent; hasMask=$HasMask.IsPresent} | ConvertTo-Json -Compress
$script = Get-Content -LiteralPath (Join-Path $PSScriptRoot 'finish.jsx') -Raw -Encoding UTF8
$ps = New-Object -ComObject Photoshop.Application
$ps.DoJavaScript($script.Replace('__OPTIONS__', $options))
foreach ($name in $outputs) {
    $path = Join-Path $dir $name
    if (-not (Test-Path -LiteralPath $path -PathType Leaf)) { throw "Missing $name" }
    if ((Get-Item -LiteralPath $path).Length -eq 0) { throw "Empty $name" }
}
