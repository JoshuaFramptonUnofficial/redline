# Draws the first Redline icon: the red line on a near-black square
# (docs/PLAN-02-THE-PARTS.md, D9). It stands in until there is a real logo; a
# real one replaces it by swapping the picture and running Tauri's own command:
#
#   powershell -File scripts/make-icon.ps1
#   npm run tauri icon src-tauri/app-icon.png
#
# Nothing is installed for this: it uses the drawing parts Windows already has.
param(
    [string]$Out = (Join-Path $PSScriptRoot '..\src-tauri\app-icon.png')
)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Drawing
Add-Type -ReferencedAssemblies System.Drawing -TypeDefinition @"
using System;
using System.Drawing;
using System.Drawing.Drawing2D;
public static class RedlineIcon {
  // A rectangle with round corners, as a shape that can be filled.
  public static GraphicsPath Rounded(int x, int y, int size, int radius) {
    var d = radius * 2;
    var path = new GraphicsPath();
    path.AddArc(x, y, d, d, 180, 90);
    path.AddArc(x + size - d, y, d, d, 270, 90);
    path.AddArc(x + size - d, y + size - d, d, d, 0, 90);
    path.AddArc(x, y + size - d, d, d, 90, 90);
    path.CloseFigure();
    return path;
  }
}
"@
$size = 1024
$margin = 64
$bitmap = New-Object System.Drawing.Bitmap $size, $size
$graphics = [System.Drawing.Graphics]::FromImage($bitmap)
$graphics.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
$graphics.Clear([System.Drawing.Color]::Transparent)
# The card colour of the design language (3.1), so the icon shows on a dark taskbar and a light one.
$square = [RedlineIcon]::Rounded($margin, $margin, $size - 2 * $margin, 224)
$graphics.FillPath((New-Object System.Drawing.SolidBrush ([System.Drawing.Color]::FromArgb(255, 20, 21, 24))), $square)
# The wordmark's shape: the word as one light bar, and the red line under its
# left end (3.3). Bold enough to read at the taskbar's size, and not a lone
# red bar, which would read as a "remove" sign.
$word = New-Object System.Drawing.Rectangle 272, 336, 480, 88
$graphics.FillRectangle((New-Object System.Drawing.SolidBrush ([System.Drawing.Color]::FromArgb(255, 240, 239, 235))), $word)
$line = New-Object System.Drawing.Rectangle 272, 456, 240, 80
$graphics.FillRectangle((New-Object System.Drawing.SolidBrush ([System.Drawing.Color]::FromArgb(255, 229, 72, 77))), $line)
$graphics.Dispose()
$target = [System.IO.Path]::GetFullPath($Out)
$bitmap.Save($target, [System.Drawing.Imaging.ImageFormat]::Png)
$bitmap.Dispose()
Write-Output "saved $target"
