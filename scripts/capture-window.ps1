# Saves a picture of the running Redline window, so that a change can be checked
# without a person at the screen.
#
#   powershell -File scripts/capture-window.ps1                       # the window titled Redline
#   powershell -File scripts/capture-window.ps1 -MoveTo "150,250"     # first move it to that spot
#   powershell -File scripts/capture-window.ps1 -Out "$env:TEMP\a.png" -TimeoutSeconds 180
#
# The window is found by its exact title. The picture is taken from the screen, so
# anything in front of the window is in the picture too.
param(
    [string]$Title = 'Redline',
    [string]$Out = "$env:TEMP\redline-window.png",
    [int]$TimeoutSeconds = 120,
    [string]$MoveTo = ''
)
Add-Type -AssemblyName System.Drawing
Add-Type @"
using System;
using System.Runtime.InteropServices;
public static class Win {
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left, Top, Right, Bottom; }
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern IntPtr FindWindow(string cls, string title);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
  [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr h, IntPtr after, int x, int y, int cx, int cy, uint flags);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
}
"@
[void][Win]::SetProcessDPIAware()
$deadline = (Get-Date).AddSeconds($TimeoutSeconds)
$handle = [IntPtr]::Zero
while ((Get-Date) -lt $deadline) {
    # A null class name has to be passed this way: $null would become an empty string.
    $handle = [Win]::FindWindow([NullString]::Value, $Title)
    if ($handle -ne [IntPtr]::Zero -and [Win]::IsWindowVisible($handle)) { break }
    $handle = [IntPtr]::Zero
    Start-Sleep -Milliseconds 500
}
if ($handle -eq [IntPtr]::Zero) { Write-Output "no visible window titled '$Title' appeared"; exit 1 }
if ($MoveTo -ne '') {
    $spot = $MoveTo.Split(',') | ForEach-Object { [int]$_ }
    # 0x0001 keeps the size, 0x0004 keeps the place in the window order.
    [void][Win]::SetWindowPos($handle, [IntPtr]::Zero, $spot[0], $spot[1], 0, 0, 0x0001 -bor 0x0004)
    Start-Sleep -Milliseconds 800
}
# Let the page load and its first work run.
Start-Sleep -Seconds 3
$rect = New-Object Win+RECT
[void][Win]::GetWindowRect($handle, [ref]$rect)
$width = $rect.Right - $rect.Left
$height = $rect.Bottom - $rect.Top
$bitmap = New-Object System.Drawing.Bitmap $width, $height
$graphics = [System.Drawing.Graphics]::FromImage($bitmap)
$graphics.CopyFromScreen($rect.Left, $rect.Top, 0, 0, $bitmap.Size)
$bitmap.Save($Out, [System.Drawing.Imaging.ImageFormat]::Png)
$graphics.Dispose()
$bitmap.Dispose()
Write-Output "saved $Out ($width x $height at $($rect.Left), $($rect.Top))"
