# Draws the backdrop behind every page (docs/DESIGN-LANGUAGE.md 3.6) until the built-in
# game art is chosen in Plan 6: a storm sky going red at the horizon, one tripod on it.
#
#   powershell -File scripts/make-backdrop.ps1
#
# It is drawn small, already dark, and the window stretches it, which softens it for free.
# A live blur over the whole window would be redrawn on every frame of a resize.
# Nothing is installed for this: it uses the drawing parts Windows already has.
param(
    [string]$Out = (Join-Path $PSScriptRoot '..\src\parts\frame\backdrop.png'),
    [int]$Width = 320,
    [int]$Height = 180
)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Drawing
$bitmap = New-Object System.Drawing.Bitmap $Width, $Height
$g = [System.Drawing.Graphics]::FromImage($bitmap)
$g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
$horizon = [int]($Height * 0.79)

# Sky: near-black at the top, a dark red toward the horizon.
$sky = New-Object System.Drawing.Drawing2D.LinearGradientBrush (New-Object System.Drawing.Point 0, 0), (New-Object System.Drawing.Point 0, $horizon), ([System.Drawing.Color]::FromArgb(255, 9, 10, 12)), ([System.Drawing.Color]::FromArgb(255, 30, 11, 13))
$g.FillRectangle($sky, 0, 0, $Width, $horizon + 1)

# The storm's glow on the horizon, off to the right.
$glowPath = New-Object System.Drawing.Drawing2D.GraphicsPath
$glowPath.AddEllipse([int]($Width * 0.2), [int]($Height * 0.55), [int]($Width * 0.95), [int]($Height * 0.5))
$glow = New-Object System.Drawing.Drawing2D.PathGradientBrush $glowPath
$glow.CenterColor = [System.Drawing.Color]::FromArgb(110, 120, 28, 32)
$glow.SurroundColors = @([System.Drawing.Color]::FromArgb(0, 120, 28, 32))
$g.FillPath($glow, $glowPath)

# One tripod on the horizon: a hood and three legs.
$shape = [System.Drawing.Color]::FromArgb(255, 5, 5, 7)
$pen = New-Object System.Drawing.Pen $shape, 2.2
$pen.StartCap = [System.Drawing.Drawing2D.LineCap]::Round
$pen.EndCap = [System.Drawing.Drawing2D.LineCap]::Round
$cx = [int]($Width * 0.33); $cy = [int]($Height * 0.47)
$g.DrawBezier($pen, $cx + 4, $cy + 8, $cx + 2, $cy + 30, $cx - 10, $cy + 40, $cx - 30, $horizon)
$g.DrawBezier($pen, $cx - 6, $cy + 7, $cx - 12, $cy + 26, $cx - 28, $cy + 36, $cx - 46, $horizon)
$g.DrawBezier($pen, $cx + 14, $cy + 7, $cx + 20, $cy + 26, $cx + 36, $cy + 36, $cx + 56, $horizon)
$hood = New-Object System.Drawing.Drawing2D.GraphicsPath
$hood.AddBezier($cx - 16, $cy, $cx - 6, $cy - 9, $cx + 14, $cy - 9, $cx + 24, $cy)
$hood.AddBezier($cx + 24, $cy, $cx + 18, $cy + 10, $cx - 10, $cy + 10, $cx - 16, $cy)
$g.FillPath((New-Object System.Drawing.SolidBrush $shape), $hood)

# The ground.
$g.FillRectangle((New-Object System.Drawing.SolidBrush ([System.Drawing.Color]::FromArgb(255, 6, 6, 8))), 0, $horizon, $Width, $Height - $horizon)

$g.Dispose()
$target = [System.IO.Path]::GetFullPath($Out)
$bitmap.Save($target, [System.Drawing.Imaging.ImageFormat]::Png)
$bitmap.Dispose()
Write-Output "saved $target"
