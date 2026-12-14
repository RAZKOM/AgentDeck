# Long-lived helper the plugin talks to over stdin/stdout (one tab-separated
# request per line, one reply per line). It exists because Node has no way to
# call the Win32 window APIs without native add-ons.
#
#   <id> TAB chain TAB <pid>            -> process ancestry of <pid>
#   <id> TAB focus TAB <pid> TAB <hint> -> bring the window (and terminal tab) hosting <pid> forward
#   <id> TAB front TAB <pid> TAB <hint> -> is that window/tab what the user is looking at right now?
$ErrorActionPreference = 'Stop'

$source = @'
using System;
using System.Text;
using System.Text.RegularExpressions;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Threading;
using System.Windows.Automation;

public static class AgentDeckNative {
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool FreeConsole();
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool AttachConsole(uint pid);
  [DllImport("kernel32.dll")] static extern IntPtr GetConsoleWindow();
  [DllImport("kernel32.dll", CharSet=CharSet.Unicode)] static extern int GetConsoleTitleW(StringBuilder sb, int n);
  [DllImport("kernel32.dll", CharSet=CharSet.Unicode)] static extern bool SetConsoleTitleW(string title);
  [DllImport("kernel32.dll")] static extern bool SetConsoleCtrlHandler(IntPtr handler, bool add);
  [DllImport("kernel32.dll")] static extern uint GetCurrentThreadId();
  [DllImport("kernel32.dll", SetLastError=true)] static extern IntPtr CreateToolhelp32Snapshot(uint flags, uint pid);
  [DllImport("kernel32.dll", CharSet=CharSet.Unicode)] static extern bool Process32FirstW(IntPtr snap, ref PROCESSENTRY32 pe);
  [DllImport("kernel32.dll", CharSet=CharSet.Unicode)] static extern bool Process32NextW(IntPtr snap, ref PROCESSENTRY32 pe);
  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr h);

  [DllImport("user32.dll")] static extern IntPtr GetAncestor(IntPtr h, uint flags);
  [DllImport("user32.dll")] static extern IntPtr GetWindow(IntPtr h, uint cmd);
  [DllImport("user32.dll")] static extern bool IsWindow(IntPtr h);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] static extern bool IsIconic(IntPtr h);
  [DllImport("user32.dll")] static extern bool ShowWindow(IntPtr h, int cmd);
  [DllImport("user32.dll")] static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] static extern bool BringWindowToTop(IntPtr h);
  [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] static extern bool AttachThreadInput(uint a, uint b, bool attach);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern int GetClassNameW(IntPtr h, StringBuilder sb, int n);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern int GetWindowTextW(IntPtr h, StringBuilder sb, int n);
  [DllImport("user32.dll")] static extern int GetWindowLongW(IntPtr h, int index);
  [DllImport("user32.dll")] static extern bool EnumWindows(EnumProc cb, IntPtr l);
  [DllImport("user32.dll")] static extern uint SendInput(uint n, INPUT[] inputs, int size);
  [DllImport("user32.dll")] static extern void keybd_event(byte vk, byte scan, uint flags, UIntPtr extra);
  delegate bool EnumProc(IntPtr h, IntPtr l);

  [StructLayout(LayoutKind.Sequential, CharSet=CharSet.Unicode)]
  struct PROCESSENTRY32 {
    public uint dwSize; public uint cntUsage; public uint th32ProcessID; public IntPtr th32DefaultHeapID;
    public uint th32ModuleID; public uint cntThreads; public uint th32ParentProcessID; public int pcPriClassBase;
    public uint dwFlags; [MarshalAs(UnmanagedType.ByValTStr, SizeConst=260)] public string szExeFile;
  }
  [StructLayout(LayoutKind.Sequential)]
  struct MOUSEINPUT { public int dx; public int dy; public uint mouseData; public uint dwFlags; public uint time; public IntPtr dwExtraInfo; }
  [StructLayout(LayoutKind.Sequential)]
  struct INPUT { public uint type; public MOUSEINPUT mi; }

  const string WT_CLASS = "CASCADIA_HOSTING_WINDOW_CLASS";

  class Proc { public uint Pid; public uint Parent; public string Name; }

  static string J(string s) {
    if (s == null) return "\"\"";
    var sb = new StringBuilder("\"");
    foreach (char c in s) {
      if (c == '"' || c == '\\') { sb.Append('\\').Append(c); }
      else if (c < 0x20 || c > 0x7e) { sb.Append("\\u").Append(((int)c).ToString("x4")); }
      else sb.Append(c);
    }
    return sb.Append('"').ToString();
  }

  static List<Proc> Ancestry(uint pid) {
    var all = new Dictionary<uint, Proc>();
    IntPtr snap = CreateToolhelp32Snapshot(0x2, 0);
    if (snap != IntPtr.Zero && snap.ToInt64() != -1) {
      var pe = new PROCESSENTRY32();
      pe.dwSize = (uint)Marshal.SizeOf(typeof(PROCESSENTRY32));
      if (Process32FirstW(snap, ref pe)) {
        do { all[pe.th32ProcessID] = new Proc { Pid = pe.th32ProcessID, Parent = pe.th32ParentProcessID, Name = pe.szExeFile }; }
        while (Process32NextW(snap, ref pe));
      }
      CloseHandle(snap);
    }
    var chain = new List<Proc>();
    var seen = new HashSet<uint>();
    uint cur = pid;
    while (cur != 0 && chain.Count < 16 && seen.Add(cur)) {
      Proc p;
      if (!all.TryGetValue(cur, out p)) break;
      chain.Add(p);
      cur = p.Parent;
    }
    return chain;
  }

  public static string Chain(uint pid) {
    var sb = new StringBuilder("{\"chain\":[");
    bool first = true;
    foreach (var p in Ancestry(pid)) {
      if (!first) sb.Append(',');
      first = false;
      sb.Append("{\"pid\":").Append(p.Pid).Append(",\"name\":").Append(J(p.Name)).Append('}');
    }
    return sb.Append("]}").ToString();
  }

  static string ClassName(IntPtr h) { var sb = new StringBuilder(256); GetClassNameW(h, sb, 256); return sb.ToString(); }
  static string WindowText(IntPtr h) { var sb = new StringBuilder(512); GetWindowTextW(h, sb, 512); return sb.ToString(); }

  // Briefly join the target's console to learn its window and title.
  static bool Console(uint pid, out IntPtr window, out string title) {
    window = IntPtr.Zero; title = "";
    SetConsoleCtrlHandler(IntPtr.Zero, true); // never die from a Ctrl+C typed in that console
    FreeConsole();
    if (!AttachConsole(pid)) return false;
    try {
      window = GetConsoleWindow();
      var sb = new StringBuilder(2048);
      GetConsoleTitleW(sb, 2048);
      title = sb.ToString();
    } finally { FreeConsole(); }
    return true;
  }

  static void SetTitle(uint pid, string title) {
    FreeConsole();
    if (!AttachConsole(pid)) return;
    try { SetConsoleTitleW(title); } finally { FreeConsole(); }
  }

  static List<IntPtr> TopWindows(uint pid) {
    var list = new List<IntPtr>();
    EnumWindows(delegate(IntPtr h, IntPtr l) {
      uint owner; GetWindowThreadProcessId(h, out owner);
      if (owner != pid || !IsWindowVisible(h)) return true;
      if (GetWindow(h, 4) != IntPtr.Zero) return true;            // owned popup
      if ((GetWindowLongW(h, -20) & 0x80) != 0) return true;      // tool window
      if (WindowText(h).Length == 0) return true;
      list.Add(h);
      return true;
    }, IntPtr.Zero);
    return list;
  }

  static readonly HashSet<string> Stop = new HashSet<string>(StringComparer.OrdinalIgnoreCase) {
    "explorer.exe", "sihost.exe", "svchost.exe", "services.exe", "winlogon.exe", "wininit.exe", "userinit.exe", "StreamDeck.exe"
  };

  // The top-level window the user would recognise as "where that agent is running".
  static IntPtr Host(uint pid, string hint, out string title, out string how) {
    IntPtr cw; title = ""; how = "none";
    if (Console(pid, out cw, out title) && cw != IntPtr.Zero) {
      IntPtr owner = GetAncestor(cw, 3); // root owner: Windows Terminal owns the pseudo console window
      if (owner != IntPtr.Zero && owner != cw && IsWindowVisible(owner)) { how = "console-owner"; return owner; }
      if (ClassName(cw) == "ConsoleWindowClass" && IsWindowVisible(cw)) { how = "console"; return cw; }
    }
    // Other terminals (VS Code, JetBrains, WezTerm...): nearest ancestor that has a window.
    foreach (var p in Ancestry(pid)) {
      if (Stop.Contains(p.Name)) break;
      var wins = TopWindows(p.Pid);
      if (wins.Count == 0) continue;
      how = "ancestor:" + p.Name;
      if (!String.IsNullOrEmpty(hint)) {
        foreach (var w in wins) if (WindowText(w).IndexOf(hint, StringComparison.OrdinalIgnoreCase) >= 0) return w;
      }
      return wins[0];
    }
    return IntPtr.Zero;
  }

  static bool IsFront(IntPtr h) { return GetForegroundWindow() == h; }

  static string Raise(IntPtr h) {
    if (IsIconic(h)) ShowWindow(h, 9);
    if (IsFront(h)) return "already";
    SetForegroundWindow(h);
    Thread.Sleep(15);
    if (IsFront(h)) return "direct";
    // Windows only lets the foreground thread hand focus over, so borrow its input queue.
    uint ignore; uint fg = GetWindowThreadProcessId(GetForegroundWindow(), out ignore); uint me = GetCurrentThreadId();
    if (fg != 0 && fg != me) {
      AttachThreadInput(me, fg, true);
      BringWindowToTop(h); SetForegroundWindow(h);
      AttachThreadInput(me, fg, false);
      Thread.Sleep(15);
      if (IsFront(h)) return "attach";
    }
    // A synthetic (zero-movement) input event makes this process eligible to set the foreground.
    var inputs = new INPUT[1]; inputs[0].type = 0;
    SendInput(1, inputs, Marshal.SizeOf(typeof(INPUT)));
    SetForegroundWindow(h);
    Thread.Sleep(15);
    if (IsFront(h)) return "input";
    keybd_event(0x12, 0, 0, UIntPtr.Zero);
    SetForegroundWindow(h);
    keybd_event(0x12, 0, 2, UIntPtr.Zero);
    Thread.Sleep(30);
    return IsFront(h) ? "alt" : null;
  }

  // Claude prefixes the title with a spinner glyph that changes constantly; compare without it.
  static string Norm(string s) {
    string n = Regex.Replace(s ?? "", @"^[^\p{L}\p{N}]+", "").Trim();
    return n.Length > 0 ? n : (s ?? "").Trim();
  }

  static AutomationElementCollection Tabs(IntPtr host) {
    var root = AutomationElement.FromHandle(host);
    return root.FindAll(TreeScope.Descendants, new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.TabItem));
  }

  static bool Select(AutomationElement tab) {
    object pattern;
    if (!tab.TryGetCurrentPattern(SelectionItemPattern.Pattern, out pattern)) return false;
    var item = (SelectionItemPattern)pattern;
    if (!item.Current.IsSelected) item.Select();
    return true;
  }

  static AutomationElement FindByName(IntPtr host, string name, bool exact, out int count) {
    AutomationElement hit = null; count = 0;
    string want = exact ? name : Norm(name);
    foreach (AutomationElement tab in Tabs(host)) {
      string have = exact ? tab.Current.Name : Norm(tab.Current.Name);
      if (have == want) { count++; if (hit == null) hit = tab; }
    }
    return hit;
  }

  // Windows Terminal keeps many consoles in one window: pick the right tab.
  static string SelectTab(IntPtr host, uint pid, string title) {
    try {
      int count;
      if (Tabs(host).Count <= 1) return "single";
      var hit = FindByName(host, title, false, out count);
      if (count == 1) return Select(hit) ? "title" : "unselectable";
      // No unique match (same title twice, or the title changed under us): stamp the
      // console with a unique title for a moment and look for that instead.
      string marker = "agentdeck-" + Guid.NewGuid().ToString("N").Substring(0, 10);
      string result = count > 1 ? "ambiguous" : "notfound";
      SetTitle(pid, marker);
      try {
        for (int i = 0; i < 12; i++) {
          Thread.Sleep(40);
          var tab = FindByName(host, marker, true, out count);
          if (tab != null) { result = Select(tab) ? "marker" : "unselectable"; break; }
        }
      } finally { SetTitle(pid, title); }
      return result;
    } catch (Exception e) { return "error:" + e.GetType().Name; }
  }

  public static string Focus(uint pid, string hint) {
    string title, how;
    IntPtr host = Host(pid, hint, out title, out how);
    if (host == IntPtr.Zero) return "{\"ok\":false,\"reason\":\"no window found\"}";
    string tab = ClassName(host) == WT_CLASS ? SelectTab(host, pid, title) : "n/a";
    string raised = Raise(host);
    return "{\"ok\":" + (raised != null ? "true" : "false") + ",\"window\":" + host.ToInt64() + ",\"how\":" + J(how) + ",\"tab\":" + J(tab) + ",\"raise\":" + J(raised ?? "failed") + "}";
  }

  public static string Front(uint pid, string hint) {
    IntPtr fg = GetForegroundWindow();
    string title, how;
    IntPtr host = Host(pid, hint, out title, out how);
    bool front = host != IntPtr.Zero && host == fg && !IsIconic(host);
    if (front && ClassName(host) == WT_CLASS) {
      try {
        string want = Norm(title);
        foreach (AutomationElement tab in Tabs(host)) {
          object pattern;
          if (!tab.TryGetCurrentPattern(SelectionItemPattern.Pattern, out pattern)) continue;
          if (((SelectionItemPattern)pattern).Current.IsSelected) { front = Norm(tab.Current.Name) == want; break; }
        }
      } catch (Exception) { }
    }
    return "{\"front\":" + (front ? "true" : "false") + "}";
  }
}
'@

Add-Type -TypeDefinition $source -ReferencedAssemblies UIAutomationClient, UIAutomationTypes, WindowsBase

$utf8 = New-Object System.Text.UTF8Encoding $false
$stdin = New-Object System.IO.StreamReader([Console]::OpenStandardInput(), $utf8)
$stdout = New-Object System.IO.StreamWriter([Console]::OpenStandardOutput(), $utf8)
$stdout.AutoFlush = $true
$stdout.WriteLine("ready")

while ($null -ne ($line = $stdin.ReadLine())) {
  $parts = $line.Split("`t")
  if ($parts.Length -lt 2) { continue }
  $reply = '{"error":"unknown command"}'
  try {
    $hint = if ($parts.Length -gt 3) { $parts[3] } else { '' }
    switch ($parts[1]) {
      'chain' { $reply = [AgentDeckNative]::Chain([uint32]$parts[2]) }
      'focus' { $reply = [AgentDeckNative]::Focus([uint32]$parts[2], $hint) }
      'front' { $reply = [AgentDeckNative]::Front([uint32]$parts[2], $hint) }
      'ping'  { $reply = '{"ok":true}' }
    }
  } catch {
    $reply = '{"error":' + (ConvertTo-Json ([string]$_.Exception.Message) -Compress) + '}'
  }
  $stdout.WriteLine($parts[0] + "`t" + $reply)
}
