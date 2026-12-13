# Makes small JPEG copies of Project 05 Revive's pictures for the parts page
# (docs/PLAN-02-THE-PARTS.md, D15). The parts page is the one place that shows a
# mod before the catalogue exists, and it shows that one because its pictures
# are the project's own. The site's folder is only read.
#
#   powershell -File scripts/make-site-pictures.ps1
#   powershell -File scripts/make-site-pictures.ps1 -Source <folder> -Width 960
#
# Nothing is installed for this: it uses the picture components Windows already has.
param(
    [string]$Source = 'V:\WotWDev\2005\wotw-mods-site\assets\revive',
    [string]$Out = (Join-Path $PSScriptRoot '..\src\parts\parts-page\pictures'),
    [int]$Width = 960
)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName PresentationCore, WindowsBase
# An absolute folder, so the picture is not written wherever the shell happens to be.
$Out = [System.IO.Path]::GetFullPath($Out)
New-Item -ItemType Directory -Force -Path $Out | Out-Null
Get-ChildItem -Path $Source -Filter 'screenshot-*.webp' | Sort-Object Name | ForEach-Object {
    $stream = [System.IO.File]::OpenRead($_.FullName)
    try {
        $decoder = [System.Windows.Media.Imaging.BitmapDecoder]::Create($stream, 'PreservePixelFormat', 'OnLoad')
    } finally { $stream.Dispose() }
    $frame = $decoder.Frames[0]
    $scale = [Math]::Min(1.0, $Width / $frame.PixelWidth)
    $transformed = New-Object System.Windows.Media.Imaging.TransformedBitmap $frame, (New-Object System.Windows.Media.ScaleTransform $scale, $scale)
    $encoder = New-Object System.Windows.Media.Imaging.JpegBitmapEncoder
    $encoder.QualityLevel = 84
    $encoder.Frames.Add([System.Windows.Media.Imaging.BitmapFrame]::Create($transformed))
    $target = Join-Path $Out ('05-revive-' + $_.BaseName.Substring($_.BaseName.Length - 2) + '.jpg')
    $output = [System.IO.File]::Create($target)
    try { $encoder.Save($output) } finally { $output.Dispose() }
    Write-Output "$($_.Name) -> $target, $([int]($frame.PixelWidth * $scale)) by $([int]($frame.PixelHeight * $scale))"
}
