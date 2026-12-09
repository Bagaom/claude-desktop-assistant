# Очі Claude: читає активне вікно через Windows UI Automation і віддає компактний текст.
# Без скриншотів. Кожен інтерактивний елемент отримує номер, дія йде по номеру.
#   uia.ps1 -Cmd read  [-Arg вікно] [-Max 120]   елементи вікна (без -Arg активне), фокус не краде
#   uia.ps1 -Cmd find  [-Arg вікно] -Text "слово"   лише елементи зі словом: найдешевше
#   uia.ps1 -Cmd set   -Arg <номер> -Text <значення>   повзунок (гучність тощо)
#   uia.ps1 -Cmd windows                  відкриті вікна верхнього рівня
#   uia.ps1 -Cmd focus  -Arg "<частина назви вікна>"
#   uia.ps1 -Cmd click  -Arg <номер>      клік по елементу з останнього read
#   uia.ps1 -Cmd type   -Arg <номер> -Text "..."   вписати значення в поле
param(
  [string]$Cmd = 'read',
  [string]$Arg = '',
  [string]$Text = '',
  [int]$Max = 400
)
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.Encoding]::UTF8
Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes, WindowsBase
Add-Type @'
using System; using System.Runtime.InteropServices;
public static class VoltWin {
  [DllImport("user32.dll")] public static extern bool SetProcessDpiAwarenessContext(IntPtr v);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
  public struct RECT { public int L, T, R, B; }
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int c);
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
  [DllImport("user32.dll")] public static extern void mouse_event(uint f, uint x, uint y, uint d, UIntPtr e);
  public static void Click(int x, int y) { SetCursorPos(x, y); mouse_event(2,0,0,0,UIntPtr.Zero); mouse_event(4,0,0,0,UIntPtr.Zero); }
}
'@
# Фізичні пікселі: без цього на масштабі 137.5% UIA і курсор жили в різних координатах і кліки йшли мимо
[void][VoltWin]::SetProcessDpiAwarenessContext([IntPtr]-4)
$AE = [System.Windows.Automation.AutomationElement]
$CT = [System.Windows.Automation.ControlType]
$script:Query = ''
$cache = Join-Path $env:TEMP 'volt-eyes-last.json'

# Які типи вважаємо корисними: інтерактивні плюс текст і заголовки
$useful = @('Button','Edit','Hyperlink','MenuItem','ListItem','TabItem','CheckBox','RadioButton','ComboBox','TreeItem','DataItem','SplitButton','Document','Text','Header','HeaderItem','Slider','ProgressBar','Spinner','ScrollBar','Image')
$clickable = @('Button','Hyperlink','MenuItem','ListItem','TabItem','CheckBox','RadioButton','ComboBox','TreeItem','DataItem','SplitButton','HeaderItem')

function Short([string]$s, [int]$n = 60) {
  if (-not $s) { return '' }
  $s = ($s -replace '\s+', ' ').Trim()
  if ($s.Length -gt $n) { $s.Substring(0, $n) + '…' } else { $s }
}

function Find-Window([string]$part) {
  $wins = $AE::RootElement.FindAll([System.Windows.Automation.TreeScope]::Children, [System.Windows.Automation.Condition]::TrueCondition)
  $w = $wins | Where-Object { $_.Current.Name -like "*$part*" -or (Get-Process -Id $_.Current.ProcessId -EA SilentlyContinue).ProcessName -like "*$part*" } | Select-Object -First 1
  if (-not $w) { throw "Вікно '$part' не знайдено" }
  $w
}

function Read-Window($win) {
  if (-not $win) { $win = $AE::FromHandle([VoltWin]::GetForegroundWindow()) }
  $cond = [System.Windows.Automation.Condition]::TrueCondition
  $all = $win.FindAll([System.Windows.Automation.TreeScope]::Descendants, $cond)
  $items = New-Object System.Collections.ArrayList
  $seen = @{}
  foreach ($e in $all) {
    if ($items.Count -ge $Max) { break }
    try {
      $c = $e.Current
      if ($c.IsOffscreen) { continue }
      $type = $c.ControlType.ProgrammaticName -replace '^ControlType\.', ''
      if ($useful -notcontains $type) { continue }
      $name = Short $c.Name
      $val = ''
      if ($type -in @('Slider','ProgressBar','Spinner')) {
        $rp = $null
        if ($e.TryGetCurrentPattern([System.Windows.Automation.RangeValuePattern]::Pattern, [ref]$rp)) { $val = "$([math]::Round($rp.Current.Value)) з $([math]::Round($rp.Current.Maximum))" }
      }
      if ($type -in @('Edit','ComboBox','Document')) {
        $vp = $null
        if ($e.TryGetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern, [ref]$vp)) { $val = Short $vp.Current.Value 80 }
      }
      if (-not $name -and -not $val -and $type -notin @('Edit','Document')) { continue }
      $r = $c.BoundingRectangle
      if ($r.Width -le 0 -or $r.Height -le 0) { continue }
      $key = "$type|$name|$([int]$r.X)|$([int]$r.Y)"
      if ($seen[$key]) { continue }; $seen[$key] = 1
      [void]$items.Add([pscustomobject]@{
        t = $type; n = $name; v = $val
        x = [int]($r.X + $r.Width / 2); y = [int]($r.Y + $r.Height / 2)
        r = @([int]$r.Left, [int]$r.Top, [int]$r.Right, [int]$r.Bottom)
        id = $c.AutomationId
      })
    } catch { }
  }
  $title = $win.Current.Name
  $proc = (Get-Process -Id $win.Current.ProcessId -ErrorAction SilentlyContinue).ProcessName
  $wr = New-Object VoltWin+RECT; [void][VoltWin]::GetWindowRect([IntPtr]$win.Current.NativeWindowHandle, [ref]$wr)
  @{ title = $title; proc = $proc; rect = @($wr.L, $wr.T, $wr.R, $wr.B); items = $items } | ConvertTo-Json -Depth 4 -Compress | Set-Content -Encoding UTF8 $cache
  "[$proc] $(Short $title 90)"
  $i = 0
  $shown = 0
  foreach ($it in $items) {
    $i++
    if ($script:Query -and -not ("$($it.n) $($it.v)" -like "*$script:Query*")) { continue }
    if ($script:Query -eq '' -and $it.t -in @('DataItem','Text') -and $shown -ge 40) { continue }
    $shown++
    $line = "$i $($it.t)"
    if ($it.n) { $line += " `"$($it.n)`"" }
    if ($it.v) { $line += " =`"$($it.v)`"" }
    $line
  }
  if ($script:Query -and $shown -eq 0) { "(нема '$script:Query' серед $($items.Count) елементів)" }
  if ($items.Count -eq 0) { '(UIA нічого не віддає: можливо canvas/гра, тоді треба ocr)' }
}

function Get-Item([string]$n) {
  if (-not (Test-Path $cache)) { throw 'Спершу read' }
  $d = Get-Content $cache -Raw -Encoding UTF8 | ConvertFrom-Json
  $idx = [int]$n - 1
  if ($idx -lt 0 -or $idx -ge @($d.items).Count) { throw "Нема елемента $n" }
  @($d.items)[$idx]
}

function Find-Live($it) {
  # Живий елемент: під точкою центру, а якщо там інший, шукаємо за назвою й типом в активному вікні
  $e = $AE::FromPoint((New-Object System.Windows.Point($it.x, $it.y)))
  if ($e -and $e.Current.Name -eq $it.n -and ($e.Current.ControlType.ProgrammaticName -replace '^ControlType\.', '') -eq $it.t) { return $e }
  try {
    $d = Get-Content $cache -Raw -Encoding UTF8 | ConvertFrom-Json
    $w = Find-Window $d.title
    $c = New-Object System.Windows.Automation.PropertyCondition($AE::NameProperty, $it.n)
    foreach ($x in $w.FindAll([System.Windows.Automation.TreeScope]::Descendants, $c)) {
      if (($x.Current.ControlType.ProgrammaticName -replace '^ControlType\.', '') -eq $it.t) { return $x }
    }
  } catch { }
  $e
}

switch ($Cmd) {
  'find' { $script:Query = $Text; if ($Arg) { Read-Window (Find-Window $Arg) } else { Read-Window } }
  'set' {
    # Повзунок: RangeValue.SetValue; якщо не дозволено (браузери), фокус і стрілки до потрібного значення
    $it = Get-Item $Arg
    $e = Find-Live $it
    $target = [double]$Text
    $rp = $null
    if (-not ($e -and $e.TryGetCurrentPattern([System.Windows.Automation.RangeValuePattern]::Pattern, [ref]$rp))) { throw "Елемент $Arg не повзунок" }
    $ok = $false
    if (-not $rp.Current.IsReadOnly) { try { $rp.SetValue($target); $ok = $true } catch { } }
    if (-not $ok -or [math]::Abs($rp.Current.Value - $target) -gt 1) {
      try { $e.SetFocus() } catch { [VoltWin]::Click($it.x, $it.y) }
      Start-Sleep -Milliseconds 120
      Add-Type -AssemblyName System.Windows.Forms
      for ($k = 0; $k -lt 60; $k++) {
        $v = $rp.Current.Value
        if ([math]::Abs($v - $target) -le [math]::Max(1, $rp.Current.SmallChange / 2)) { break }
        [System.Windows.Forms.SendKeys]::SendWait($(if ($v -lt $target) { '{RIGHT}' } else { '{LEFT}' }))
        Start-Sleep -Milliseconds 25
      }
    }
    "ok: $($it.n) = $([math]::Round($rp.Current.Value)) з $([math]::Round($rp.Current.Maximum))"
  }
  'item' {
    $d = Get-Content $cache -Raw -Encoding UTF8 | ConvertFrom-Json
    $it = @($d.items)[[int]$Arg - 1]
    @{ win = @{ proc = $d.proc; title = $d.title; rect = $d.rect }; el = @{ name = $it.n; type = $it.t; id = $it.id; rect = $it.r }; x = $it.x; y = $it.y } | ConvertTo-Json -Compress -Depth 4
  }
  'read' { if ($Arg) { Read-Window (Find-Window $Arg) } else { Read-Window } }
  'windows' {
    $root = $AE::RootElement
    $wins = $root.FindAll([System.Windows.Automation.TreeScope]::Children, [System.Windows.Automation.Condition]::TrueCondition)
    foreach ($w in $wins) {
      $n = $w.Current.Name
      if ($n) { "$((Get-Process -Id $w.Current.ProcessId -EA SilentlyContinue).ProcessName): $(Short $n 90)" }
    }
  }
  'focus' {
    $w = Find-Window $Arg
    $h = [IntPtr]$w.Current.NativeWindowHandle
    [void][VoltWin]::ShowWindow($h, 9); [void][VoltWin]::SetForegroundWindow($h)
    Start-Sleep -Milliseconds 300
    Read-Window
  }
  'click' {
    $it = Get-Item $Arg
    $e = Find-Live $it
    $done = $false
    foreach ($p in @([System.Windows.Automation.InvokePattern]::Pattern, [System.Windows.Automation.SelectionItemPattern]::Pattern, [System.Windows.Automation.TogglePattern]::Pattern, [System.Windows.Automation.ExpandCollapsePattern]::Pattern)) {
      $pat = $null
      if ($e -and $e.TryGetCurrentPattern($p, [ref]$pat)) {
        switch -Wildcard ($p.ProgrammaticName) {
          '*Invoke*' { $pat.Invoke() }
          '*SelectionItem*' { $pat.Select() }
          '*Toggle*' { $pat.Toggle() }
          '*ExpandCollapse*' { $pat.Expand() }
        }
        $done = $true; break
      }
    }
    if (-not $done) { [VoltWin]::Click($it.x, $it.y) }
    "ok: $($it.t) `"$($it.n)`""
  }
  'type' {
    $it = Get-Item $Arg
    $e = Find-Live $it
    $vp = $null
    if ($e -and $e.TryGetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern, [ref]$vp) -and -not $vp.Current.IsReadOnly) {
      $vp.SetValue($Text)
    } else {
      [VoltWin]::Click($it.x, $it.y); Start-Sleep -Milliseconds 150
      Add-Type -AssemblyName System.Windows.Forms
      [System.Windows.Forms.SendKeys]::SendWait(($Text -replace '([+^%~(){}\[\]])', '{$1}'))
    }
    "ok: вписано в $($it.t) `"$($it.n)`""
  }
  default { throw "Невідома команда $Cmd" }
}
