# Медіа без токенів: стан і керування плеєрами Windows (SMTC) + гучність клавішами.
#   media.ps1 status | play | pause | toggle | next | prev | up [N] | down [N] | mute | set <0-100>
param([string]$Cmd = 'status', [int]$N = 5)
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.Encoding]::UTF8
Add-Type @'
using System; using System.Runtime.InteropServices;
public static class VKey { [DllImport("user32.dll")] static extern void keybd_event(byte k, byte s, uint f, UIntPtr e);
  public static void Press(byte k, int n) { for (int i = 0; i < n; i++) { keybd_event(k,0,0,UIntPtr.Zero); keybd_event(k,0,2,UIntPtr.Zero); System.Threading.Thread.Sleep(15); } } }
'@
function Get-Session {
  Add-Type -AssemblyName System.Runtime.WindowsRuntime
  $asTask = [System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object { $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1' } | Select-Object -First 1
  $null = [Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager, Windows.Media.Control, ContentType = WindowsRuntime]
  $op = [Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager]::RequestAsync()
  $t = $asTask.MakeGenericMethod([Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager]).Invoke($null, @($op))
  $t.Wait(3000) | Out-Null
  # Власний голос Claude (electron) теж реєструється як медіа: пропускаємо його
  $all = @($t.Result.GetSessions()) | Where-Object { $_.SourceAppUserModelId -notmatch 'electron' }
  $cur = $t.Result.GetCurrentSession()
  if ($cur -and $cur.SourceAppUserModelId -notmatch 'electron') { return $cur }
  ($all | Where-Object { $_.GetPlaybackInfo().PlaybackStatus.ToString() -eq 'Playing' } | Select-Object -First 1), ($all | Select-Object -First 1) | Where-Object { $_ } | Select-Object -First 1
}
switch ($Cmd) {
  'up' { [VKey]::Press(0xAF, $N); 'гучніше' }
  'down' { [VKey]::Press(0xAE, $N); 'тихіше' }
  'mute' { [VKey]::Press(0xAD, 1); 'звук перемкнено' }
  'set' { [VKey]::Press(0xAE, 50); [VKey]::Press(0xAF, [int]($N / 2)); "гучність $N" }
  'next' { [VKey]::Press(0xB0, 1); 'наступний' }
  'prev' { [VKey]::Press(0xB1, 1); 'попередній' }
  'toggle' { [VKey]::Press(0xB3, 1); 'пауза/грати' }
  default {
    $s = Get-Session
    if (-not $s) { 'none'; break }
    $st = $s.GetPlaybackInfo().PlaybackStatus.ToString()
    if ($Cmd -eq 'status') { "$st $($s.SourceAppUserModelId)"; break }
    if ($Cmd -eq 'play' -and $st -ne 'Playing') { [VKey]::Press(0xB3, 1) }
    if ($Cmd -eq 'pause' -and $st -eq 'Playing') { [VKey]::Press(0xB3, 1) }
    "$Cmd ($st, $($s.SourceAppUserModelId))"
  }
}
