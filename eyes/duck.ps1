# Приглушення музики, поки користувач говорить. Живий процес: main.mjs шле рядки в stdin.
#   duck     музика (chrome, spotify, vlc...) до 20% від поточної, поточну запамʼятовуємо
#   restore  повернути як було. Страховка: сам повертає через 20 с, і при закритті stdin.
$ErrorActionPreference = 'Stop'
Add-Type @'
using System; using System.Collections.Generic; using System.Diagnostics; using System.Runtime.InteropServices;
[Guid("A95664D2-9614-4F35-A746-DE8DB63617E6"),InterfaceType(ComInterfaceType.InterfaceIsIUnknown)] interface IMMDeviceEnumerator{int a();int GetDefaultAudioEndpoint(int f,int r,out IMMDevice d);}
[Guid("D666063F-1587-4E43-81F1-B948E807363F"),InterfaceType(ComInterfaceType.InterfaceIsIUnknown)] interface IMMDevice{int Activate(ref Guid id,int ctx,IntPtr p,[MarshalAs(UnmanagedType.IUnknown)]out object o);}
[Guid("77AA99A0-1BD6-484F-8BC7-2C654C9A9B6F"),InterfaceType(ComInterfaceType.InterfaceIsIUnknown)] interface IASM2{int a();int b();int GetSessionEnumerator(out IASE e);}
[Guid("E2F5BB11-0570-40CA-ACDD-3AA01277DEE8"),InterfaceType(ComInterfaceType.InterfaceIsIUnknown)] interface IASE{int GetCount(out int c);int GetSession(int i,out IASC s);}
[Guid("F4B1A599-7266-4319-A8CA-E70ACB11E8CD"),InterfaceType(ComInterfaceType.InterfaceIsIUnknown)] interface IASC{int a();int b();int c();int d();int e();int f();int g();int h();int i();}
[Guid("bfb7ff88-7239-4fc9-8fa2-07c950be9c6d"),InterfaceType(ComInterfaceType.InterfaceIsIUnknown)] interface IASC2{int a();int b();int c();int d();int e();int f();int g();int h();int i();int GetSessionIdentifier(out IntPtr s);int GetSessionInstanceIdentifier(out IntPtr s);int GetProcessId(out uint p);}
[Guid("87CE5498-68D6-44E5-9215-6DA47EF883D8"),InterfaceType(ComInterfaceType.InterfaceIsIUnknown)] interface ISAV{int SetMasterVolume(float v,ref Guid c);int GetMasterVolume(out float v);}
[ComImport,Guid("BCDE0395-E52F-467C-8E3D-C4579291692E")] class MMDevEnum{}
public static class Duck {
  static Dictionary<uint,float> saved = new Dictionary<uint,float>();
  static readonly string[] music = {"chrome","msedge","spotify","vlc","firefox","aimp","foobar2000"};
  static void Each(Action<ISAV,uint> act) {
    var en=(IMMDeviceEnumerator)new MMDevEnum(); IMMDevice d; en.GetDefaultAudioEndpoint(0,1,out d);
    var g=new Guid("77AA99A0-1BD6-484F-8BC7-2C654C9A9B6F"); object o; d.Activate(ref g,23,IntPtr.Zero,out o);
    IASE e; ((IASM2)o).GetSessionEnumerator(out e); int c; e.GetCount(out c);
    for(int i=0;i<c;i++){ IASC s; e.GetSession(i,out s); uint pid; ((IASC2)s).GetProcessId(out pid);
      string n=""; try{ n=Process.GetProcessById((int)pid).ProcessName.ToLower(); }catch{}
      if(Array.IndexOf(music,n)<0) continue; act((ISAV)s,pid); }
  }
  public static void Down(){ if(saved.Count>0) return; var tmp=new Dictionary<uint,float>(); var z=Guid.Empty;
    Each((v,pid)=>{ float cur; v.GetMasterVolume(out cur); if(!tmp.ContainsKey(pid)) tmp[pid]=cur; v.SetMasterVolume(Math.Min(cur,0.2f),ref z); }); saved=tmp; }
  public static void Up(){ if(saved.Count==0) return; var z=Guid.Empty; var s=saved; saved=new Dictionary<uint,float>();
    Each((v,pid)=>{ float orig; if(s.TryGetValue(pid,out orig)) v.SetMasterVolume(orig,ref z); }); }
  public static bool Ducked { get { return saved.Count>0; } }
}
'@
$sw = $null
while ($true) {
  $line = [Console]::In.ReadLine()
  if ($null -eq $line) { break }
  try {
    if ($line.Trim() -eq 'duck') { [Duck]::Down(); $sw = [Diagnostics.Stopwatch]::StartNew() }
    elseif ($line.Trim() -eq 'restore') { [Duck]::Up(); $sw = $null }
  } catch { }
}
try { [Duck]::Up() } catch { }
