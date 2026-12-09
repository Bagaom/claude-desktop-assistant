# Записувач навичок: глобально слухає мишу й клавіатуру, для кожного кліку/прокрутки
# бере елемент під курсором через UI Automation і друкує JSON-рядок у stdout.
# Події у вікнах самого Claude (шлях містить -Ignore) пропускаються.
#   recorder.ps1 -Ignore volt-pet
param([string]$Ignore = 'volt-pet')
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.Encoding]::UTF8
$cs = @'
using System; using System.Collections.Concurrent; using System.Diagnostics; using System.Runtime.InteropServices;
using System.Text; using System.Threading; using System.Windows.Automation; using System.Windows.Forms;
public static class Rec {
  delegate IntPtr Proc(int n, IntPtr w, IntPtr l);
  [DllImport("user32.dll")] static extern IntPtr SetWindowsHookEx(int id, Proc fn, IntPtr mod, uint tid);
  [DllImport("user32.dll")] static extern IntPtr CallNextHookEx(IntPtr h, int n, IntPtr w, IntPtr l);
  [DllImport("kernel32.dll")] static extern IntPtr GetModuleHandle(string n);
  [DllImport("user32.dll")] static extern bool SetProcessDpiAwarenessContext(IntPtr v);
  [DllImport("user32.dll")] static extern IntPtr WindowFromPoint(POINT p);
  [DllImport("user32.dll")] static extern IntPtr GetAncestor(IntPtr h, uint f);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint p);
  [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr h, out RECT r);
  [DllImport("user32.dll")] static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] static extern short GetAsyncKeyState(int k);
  [StructLayout(LayoutKind.Sequential)] public struct POINT { public int X, Y; }
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int L, T, R, B; }
  [StructLayout(LayoutKind.Sequential)] struct MSLL { public POINT pt; public uint mouseData, flags, time; public IntPtr extra; }
  [StructLayout(LayoutKind.Sequential)] struct KBLL { public uint vk, scan, flags, time; public IntPtr extra; }
  static Proc mp, kp;
  static BlockingCollection<long[]> q = new BlockingCollection<long[]>();
  static string ignore;
  static Stopwatch sw = Stopwatch.StartNew();

  public static void Run(string ign) {
    ignore = ign.ToLowerInvariant();
    SetProcessDpiAwarenessContext(new IntPtr(-4));
    Thread t = new Thread(Worker); t.IsBackground = true; t.Start();
    mp = MouseHook; kp = KeyHook;
    IntPtr mod = GetModuleHandle(null);
    SetWindowsHookEx(14, mp, mod, 0);
    SetWindowsHookEx(13, kp, mod, 0);
    Console.Out.WriteLine("{\"t\":\"ready\"}"); Console.Out.Flush();
    Application.Run();
  }

  static IntPtr MouseHook(int n, IntPtr w, IntPtr l) {
    if (n >= 0) {
      MSLL m = (MSLL)Marshal.PtrToStructure(l, typeof(MSLL));
      int msg = w.ToInt32();
      if (msg == 0x201 || msg == 0x202 || msg == 0x204 || msg == 0x205 || msg == 0x20A)
        q.Add(new long[] { 1, msg, m.pt.X, m.pt.Y, (short)(m.mouseData >> 16), sw.ElapsedMilliseconds });
    }
    return CallNextHookEx(IntPtr.Zero, n, w, l);
  }

  static IntPtr KeyHook(int n, IntPtr w, IntPtr l) {
    if (n >= 0) {
      int msg = w.ToInt32();
      if (msg == 0x100 || msg == 0x104) {
        KBLL k = (KBLL)Marshal.PtrToStructure(l, typeof(KBLL));
        int vk = (int)k.vk;
        bool isMod = vk == 0x10 || vk == 0x11 || vk == 0x12 || (vk >= 0xA0 && vk <= 0xA5) || vk == 0x5B || vk == 0x5C;
        if (!isMod) {
          int mods = ((GetAsyncKeyState(0x11) & 0x8000) != 0 ? 1 : 0) | ((GetAsyncKeyState(0x12) & 0x8000) != 0 ? 2 : 0)
                   | ((GetAsyncKeyState(0x10) & 0x8000) != 0 ? 4 : 0) | (((GetAsyncKeyState(0x5B) | GetAsyncKeyState(0x5C)) & 0x8000) != 0 ? 8 : 0);
          q.Add(new long[] { 2, vk, mods, 0, 0, sw.ElapsedMilliseconds });
        }
      }
    }
    return CallNextHookEx(IntPtr.Zero, n, w, l);
  }

  static string J(string s) {
    if (s == null) return "\"\"";
    StringBuilder b = new StringBuilder("\"");
    foreach (char c in s) {
      if (c == '"' || c == '\\') { b.Append('\\'); b.Append(c); }
      else if (c < ' ') b.Append(' ');
      else b.Append(c);
    }
    return b.Append('"').ToString();
  }

  static long lastWheel = -10000;
  static string lastWheelCtx = "";

  // Контекст точки: вікно верхнього рівня і елемент UIA під курсором
  static string Context(int x, int y, out bool skip) {
    skip = false;
    POINT p; p.X = x; p.Y = y;
    IntPtr top = GetAncestor(WindowFromPoint(p), 2);
    uint pid; GetWindowThreadProcessId(top, out pid);
    string proc = "", path = "";
    try { Process pr = Process.GetProcessById((int)pid); proc = pr.ProcessName; try { path = pr.MainModule.FileName; } catch { } } catch { }
    if (path.ToLowerInvariant().Contains(ignore)) { skip = true; return ""; }
    RECT r; GetWindowRect(top, out r);
    StringBuilder tb = new StringBuilder(300); GetWindowText(top, tb, 300);
    string win = "{\"proc\":" + J(proc) + ",\"path\":" + J(path) + ",\"title\":" + J(tb.ToString()) +
                 ",\"rect\":[" + r.L + "," + r.T + "," + r.R + "," + r.B + "]}";
    string el = "null";
    try {
      AutomationElement e = AutomationElement.FromPoint(new System.Windows.Point(x, y));
      if (e != null) {
        AutomationElement.AutomationElementInformation c = e.Current;
        System.Windows.Rect er = c.BoundingRectangle;
        StringBuilder anc = new StringBuilder("[");
        TreeWalker tw = TreeWalker.ControlViewWalker;
        AutomationElement a = tw.GetParent(e); int k = 0;
        while (a != null && k < 4) {
          string an = a.Current.Name;
          if (a.Current.NativeWindowHandle == top.ToInt32()) break;
          if (!string.IsNullOrEmpty(an)) { if (anc.Length > 1) anc.Append(','); anc.Append(J(an.Length > 80 ? an.Substring(0, 80) : an)); k++; }
          a = tw.GetParent(a);
        }
        anc.Append(']');
        string nm = c.Name ?? ""; if (nm.Length > 120) nm = nm.Substring(0, 120);
        el = "{\"name\":" + J(nm) + ",\"type\":" + J(c.ControlType.ProgrammaticName.Replace("ControlType.", "")) +
             ",\"id\":" + J(c.AutomationId) + ",\"cls\":" + J(c.ClassName) +
             ",\"rect\":[" + (int)er.Left + "," + (int)er.Top + "," + (int)er.Right + "," + (int)er.Bottom + "],\"anc\":" + anc + "}";
      }
    } catch { }
    return "\"win\":" + win + ",\"el\":" + el;
  }

  static void Worker() {
    foreach (long[] ev in q.GetConsumingEnumerable()) {
      try {
        string line = null;
        if (ev[0] == 2) {
          line = "{\"t\":\"key\",\"vk\":" + ev[1] + ",\"mods\":" + ev[2] + ",\"ms\":" + ev[5] + "}";
        } else {
          int msg = (int)ev[1]; int x = (int)ev[2], y = (int)ev[3];
          string b = (msg == 0x204 || msg == 0x205) ? "R" : "L";
          bool skip;
          if (msg == 0x201 || msg == 0x204) {
            string ctx = Context(x, y, out skip); if (skip) continue;
            line = "{\"t\":\"down\",\"b\":\"" + b + "\",\"x\":" + x + ",\"y\":" + y + ",\"ms\":" + ev[5] + "," + ctx + "}";
          } else if (msg == 0x202 || msg == 0x205) {
            line = "{\"t\":\"up\",\"b\":\"" + b + "\",\"x\":" + x + ",\"y\":" + y + ",\"ms\":" + ev[5] + "}";
          } else {
            string ctx = "";
            if (ev[5] - lastWheel > 600) { ctx = Context(x, y, out skip); if (skip) continue; lastWheelCtx = ctx; }
            lastWheel = ev[5];
            line = "{\"t\":\"wheel\",\"d\":" + ev[4] + ",\"x\":" + x + ",\"y\":" + y + ",\"ms\":" + ev[5] + (ctx.Length > 0 ? "," + ctx : "") + "}";
          }
        }
        Console.Out.WriteLine(line); Console.Out.Flush();
      } catch (Exception ex) { Console.Out.WriteLine("{\"t\":\"err\",\"m\":" + J(ex.Message) + "}"); Console.Out.Flush(); }
    }
  }
}
'@
Add-Type -ReferencedAssemblies UIAutomationClient, UIAutomationTypes, WindowsBase, System.Windows.Forms -TypeDefinition $cs
[Rec]::Run($Ignore)
