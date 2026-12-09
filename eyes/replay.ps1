# Відтворення навички без ШІ. Кроки з JSON-файлу (масив або {steps:[...]}).
# Кожен крок: знайти вікно (процес + заголовок), вивести наперед, знайти елемент за назвою/типом/id
# (спершу під очікуваною точкою, потім пошуком у вікні), інакше клікнути у збережену точку відносно вікна.
#   replay.ps1 -File steps.json
param([string]$File)
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.Encoding]::UTF8
$cs = @'
using System; using System.Collections.Generic; using System.Diagnostics; using System.Runtime.InteropServices;
using System.Text; using System.Threading; using System.Windows.Automation;
public static class Rp {
  [DllImport("user32.dll")] static extern bool SetProcessDpiAwarenessContext(IntPtr v);
  [DllImport("user32.dll")] static extern bool SetCursorPos(int x, int y);
  [DllImport("user32.dll")] static extern void mouse_event(uint f, int x, int y, int d, UIntPtr e);
  [DllImport("user32.dll")] static extern void keybd_event(byte k, byte s, uint f, UIntPtr e);
  [DllImport("user32.dll")] static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] static extern bool ShowWindow(IntPtr h, int c);
  [DllImport("user32.dll")] static extern bool IsIconic(IntPtr h);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr h, out RECT r);
  [DllImport("user32.dll")] static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint p);
  [DllImport("user32.dll")] static extern IntPtr WindowFromPoint(POINT p);
  [DllImport("user32.dll")] static extern IntPtr GetAncestor(IntPtr h, uint f);
  delegate bool EnumProc(IntPtr h, IntPtr l);
  [DllImport("user32.dll")] static extern bool EnumWindows(EnumProc cb, IntPtr l);
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int L, T, R, B; }
  [StructLayout(LayoutKind.Sequential)] public struct POINT { public int X, Y; }

  public static void Init() { SetProcessDpiAwarenessContext(new IntPtr(-4)); }

  public static string Title(IntPtr h) { StringBuilder b = new StringBuilder(300); GetWindowText(h, b, 300); return b.ToString(); }
  public static int[] Rect(IntPtr h) { RECT r; GetWindowRect(h, out r); return new int[] { r.L, r.T, r.R, r.B }; }

  // Вікно процесу: точний заголовок > заголовок містить підказку > будь-яке видиме з заголовком
  public static IntPtr FindWindow(string proc, string title, string hint) {
    IntPtr exact = IntPtr.Zero, partial = IntPtr.Zero, any = IntPtr.Zero;
    proc = (proc ?? "").ToLowerInvariant();
    EnumWindows(delegate (IntPtr h, IntPtr l) {
      if (!IsWindowVisible(h)) return true;
      uint pid; GetWindowThreadProcessId(h, out pid);
      string pn = "";
      try { pn = Process.GetProcessById((int)pid).ProcessName.ToLowerInvariant(); } catch { return true; }
      if (pn != proc) return true;
      string t = Title(h);
      if (t.Length == 0 && proc != "explorer") return true;
      if (t == title && exact == IntPtr.Zero) exact = h;
      else if (!string.IsNullOrEmpty(hint) && t.IndexOf(hint, StringComparison.OrdinalIgnoreCase) >= 0 && partial == IntPtr.Zero) partial = h;
      else if (any == IntPtr.Zero && t.Length > 0) any = h;
      return true;
    }, IntPtr.Zero);
    return exact != IntPtr.Zero ? exact : partial != IntPtr.Zero ? partial : any;
  }

  public static void Activate(IntPtr h) {
    if (GetForegroundWindow() == h) return;
    if (IsIconic(h)) ShowWindow(h, 9);
    keybd_event(0x12, 0, 0, UIntPtr.Zero); keybd_event(0x12, 0, 2, UIntPtr.Zero); // знімає блокування переднього плану
    SetForegroundWindow(h);
    Thread.Sleep(250);
  }

  public static IntPtr TopAt(int x, int y) { POINT p; p.X = x; p.Y = y; return GetAncestor(WindowFromPoint(p), 2); }

  static bool Same(AutomationElement e, string name, string type, string id) {
    if (e == null) return false;
    try {
      AutomationElement.AutomationElementInformation c = e.Current;
      string t = c.ControlType.ProgrammaticName.Replace("ControlType.", "");
      if (!string.IsNullOrEmpty(id) && c.AutomationId == id && t == type) return true;
      return !string.IsNullOrEmpty(name) && c.Name == name && t == type;
    } catch { return false; }
  }

  // Елемент: під очікуваною точкою (швидко), інакше пошук у вікні. Повертає прямокутник або null.
  public static int[] FindEl(IntPtr win, string name, string type, string id, int px, int py) {
    AutomationElement e = FindElement(win, name, type, id, px, py);
    if (e == null) return null;
    try {
      System.Windows.Rect r = e.Current.BoundingRectangle;
      if (r.Width <= 0 || r.Height <= 0) return null;
      return new int[] { (int)r.Left, (int)r.Top, (int)r.Right, (int)r.Bottom };
    } catch { return null; }
  }

  public static AutomationElement FindElement(IntPtr win, string name, string type, string id, int px, int py) {
    if (string.IsNullOrEmpty(name) && string.IsNullOrEmpty(id)) return null;
    try {
      AutomationElement e = AutomationElement.FromPoint(new System.Windows.Point(px, py));
      if (!Same(e, name, type, id)) {
        e = null;
        AutomationElement w = AutomationElement.FromHandle(win);
        Condition c;
        if (!string.IsNullOrEmpty(id) && !System.Text.RegularExpressions.Regex.IsMatch(id, "^[0-9]+$"))
          c = new PropertyCondition(AutomationElement.AutomationIdProperty, id);
        else
          c = new PropertyCondition(AutomationElement.NameProperty, name);
        AutomationElementCollection all = w.FindAll(TreeScope.Descendants, c);
        foreach (AutomationElement x in all) { if (Same(x, name, type, id) && !x.Current.IsOffscreen) { e = x; break; } }
      }
      return e;
    } catch { return null; }
  }

  public static void Move(int x, int y) { SetCursorPos(x, y); }
  // Повзунок під точкою: SetValue, інакше стрілки до потрібного значення
  public static string SetRange(IntPtr win, string name, string type, string id, int x, int y, double target) {
    AutomationElement e = FindElement(win, name, type, id, x, y);
    object o;
    if (e == null || !e.TryGetCurrentPattern(RangeValuePattern.Pattern, out o)) throw new Exception("нема повзунка «" + name + "»");
    RangeValuePattern rp = (RangeValuePattern)e.GetCurrentPattern(RangeValuePattern.Pattern);
    try { if (!rp.Current.IsReadOnly) rp.SetValue(target); } catch { }
    if (Math.Abs(rp.Current.Value - target) > 1) {
      try { e.SetFocus(); } catch { Click(x, y, "L", 1); }
      for (int k = 0; k < 60; k++) {
        double v = rp.Current.Value;
        if (Math.Abs(v - target) <= Math.Max(1, rp.Current.SmallChange / 2)) break;
        Key(v < target ? 0x27 : 0x25, 0);
      }
    }
    return "ok " + Math.Round(rp.Current.Value);
  }
  public static void Click(int x, int y, string b, int count) {
    SetCursorPos(x, y); Thread.Sleep(40);
    uint d = b == "R" ? 8u : 2u, u = b == "R" ? 16u : 4u;
    for (int i = 0; i < count; i++) { mouse_event(d, 0, 0, 0, UIntPtr.Zero); mouse_event(u, 0, 0, 0, UIntPtr.Zero); Thread.Sleep(60); }
  }
  public static void Drag(int x1, int y1, int x2, int y2) {
    SetCursorPos(x1, y1); Thread.Sleep(60); mouse_event(2, 0, 0, 0, UIntPtr.Zero);
    for (int i = 1; i <= 12; i++) { SetCursorPos(x1 + (x2 - x1) * i / 12, y1 + (y2 - y1) * i / 12); Thread.Sleep(15); }
    mouse_event(4, 0, 0, 0, UIntPtr.Zero);
  }
  public static void Wheel(int x, int y, int delta) {
    SetCursorPos(x, y); Thread.Sleep(60);
    int step = delta > 0 ? 120 : -120;
    for (int left = Math.Abs(delta); left > 0; left -= 120) { mouse_event(0x800, 0, 0, step, UIntPtr.Zero); Thread.Sleep(30); }
  }
  public static void Key(int vk, int mods) {
    byte[] m = { 0x11, 0x12, 0x10, 0x5B };
    for (int i = 0; i < 4; i++) if ((mods & (1 << i)) != 0) keybd_event(m[i], 0, 0, UIntPtr.Zero);
    keybd_event((byte)vk, 0, 0, UIntPtr.Zero); keybd_event((byte)vk, 0, 2, UIntPtr.Zero);
    for (int i = 3; i >= 0; i--) if ((mods & (1 << i)) != 0) keybd_event(m[i], 0, 2, UIntPtr.Zero);
    Thread.Sleep(25);
  }
}
'@
Add-Type -ReferencedAssemblies UIAutomationClient, UIAutomationTypes, WindowsBase -TypeDefinition $cs
[Rp]::Init()

$data = Get-Content $File -Raw -Encoding UTF8 | ConvertFrom-Json
$steps = if ($data.steps) { @($data.steps) } else { @($data) }

function Out-Line($o) { ($o | ConvertTo-Json -Compress -Depth 4) }

# Точка відносно вікна: елементи праворуч/знизу прив'язані до правого/нижнього краю
function Map-Point($s, [int[]]$now, [int]$x, [int]$y) {
  $r = @($s.win.rect)
  $w0 = $r[2] - $r[0]; $h0 = $r[3] - $r[1]
  $rx = $x - $r[0]; $ry = $y - $r[1]
  $nx = if ($rx -gt $w0 / 2) { $now[2] - ($r[2] - $x) } else { $now[0] + $rx }
  $ny = if ($ry -gt $h0 / 2) { $now[3] - ($r[3] - $y) } else { $now[1] + $ry }
  @([int]$nx, [int]$ny)
}

$i = 0
foreach ($s in $steps) {
  $i++
  try {
    $gap = [Math]::Min(1500, [Math]::Max(80, [int]($s.gap)))
    Start-Sleep -Milliseconds $gap
    if ($s.t -eq 'wait') { continue }
    if ($s.t -eq 'keys') {
      foreach ($k in @($s.keys)) { [Rp]::Key([int]$k[0], [int]$k[1]) }
      Out-Line @{ i = $i; ok = $true; t = 'keys' }; continue
    }
    if ($s.t -eq 'launch') {
      Start-Process $s.target; Start-Sleep -Milliseconds 1500
      Out-Line @{ i = $i; ok = $true; t = 'launch' }; continue
    }
    # Вікно
    $h = [IntPtr]::Zero
    $hint = (($s.win.title -split '\s[-–—|]\s')[0]).Trim()
    for ($try = 0; $try -lt 20 -and $h -eq [IntPtr]::Zero; $try++) {
      $h = [Rp]::FindWindow($s.win.proc, $s.win.title, $hint)
      if ($h -eq [IntPtr]::Zero) { Start-Sleep -Milliseconds 300 }
    }
    if ($h -eq [IntPtr]::Zero) { Out-Line @{ i = $i; ok = $false; error = "нема вікна $($s.win.proc) «$($s.win.title)»" }; exit 2 }
    if ($s.win.proc -ne 'explorer') { [Rp]::Activate($h) }
    $now = [Rp]::Rect($h)
    $p = Map-Point $s $now ([int]$s.x) ([int]$s.y)
    [Rp]::Move($p[0], $p[1]); Start-Sleep -Milliseconds 150   # наведення: відкриває приховані повзунки
    $how = 'point'
    if ($s.el) {
      $er = [Rp]::FindEl($h, $s.el.name, $s.el.type, $s.el.id, $p[0], $p[1])
      if ($er) {
        $o = @($s.el.rect)
        $fx = if (($o[2] - $o[0]) -gt 0) { ($s.x - $o[0]) / ($o[2] - $o[0]) } else { 0.5 }
        $fy = if (($o[3] - $o[1]) -gt 0) { ($s.y - $o[1]) / ($o[3] - $o[1]) } else { 0.5 }
        $p = @([int]($er[0] + $fx * ($er[2] - $er[0])), [int]($er[1] + $fy * ($er[3] - $er[1])))
        $how = 'element'
      }
    }
    switch ($s.t) {
      'click' { [Rp]::Click($p[0], $p[1], $(if ($s.b) { $s.b } else { 'L' }), 1) }
      'dbl' { [Rp]::Click($p[0], $p[1], 'L', 2) }
      'hover' { [Rp]::Move($p[0], $p[1]) }
      'wheel' { [Rp]::Wheel($p[0], $p[1], [int]$s.d) }
      'set' { $how = [Rp]::SetRange($h, $s.el.name, $s.el.type, $s.el.id, $p[0], $p[1], [double]$s.value) }
      'type' {
        [Rp]::Click($p[0], $p[1], 'L', 1); Start-Sleep -Milliseconds 120
        Add-Type -AssemblyName System.Windows.Forms
        [System.Windows.Forms.SendKeys]::SendWait(($s.text -replace '([+^%~(){}\[\]])', '{$1}'))
      }
      'drag' { [Rp]::Drag($p[0], $p[1], $p[0] + [int]$s.dx, $p[1] + [int]$s.dy) }
    }
    Out-Line @{ i = $i; ok = $true; t = $s.t; how = $how; name = $s.el.name }
  } catch {
    Out-Line @{ i = $i; ok = $false; error = $_.Exception.Message }; exit 3
  }
}
Out-Line @{ done = $true; steps = $i }
