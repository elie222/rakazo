param([Parameter(Mandatory = $true)][int]$OwnPid)

$ErrorActionPreference = "Stop"
[Console]::InputEncoding = [System.Text.UTF8Encoding]::new($false)
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)

Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes, WindowsBase, System.Web.Extensions
$references = @(
  [System.Windows.Automation.AutomationElement].Assembly.Location
  [System.Windows.Automation.AutomationProperty].Assembly.Location
  [System.Windows.Point].Assembly.Location
  [System.Web.Script.Serialization.JavaScriptSerializer].Assembly.Location
  [System.Diagnostics.Process].Assembly.Location
)
Add-Type -ReferencedAssemblies $references -TypeDefinition @"
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;
using System.Windows.Automation;
using System.Web.Script.Serialization;

public static class RakazoPoint {
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left, Top, Right, Bottom; }
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)] struct PROCESSENTRY32 {
    public uint dwSize, cntUsage, th32ProcessID;
    public IntPtr th32DefaultHeapID;
    public uint th32ModuleID, cntThreads, th32ParentProcessID;
    public int pcPriClassBase;
    public uint dwFlags;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 260)] public string szExeFile;
  }
  [DllImport("user32.dll")] static extern IntPtr GetTopWindow(IntPtr hWnd);
  [DllImport("user32.dll")] static extern IntPtr GetWindow(IntPtr hWnd, uint cmd);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr hWnd);
  [DllImport("user32.dll")] static extern bool ShowWindowAsync(IntPtr hWnd, int command);
  [DllImport("user32.dll")] static extern bool IsIconic(IntPtr hWnd);
  [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr hWnd, out RECT rect);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);
  [DllImport("user32.dll")] static extern int GetWindowLong(IntPtr hWnd, int index);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowText(IntPtr hWnd, StringBuilder text, int max);
  [DllImport("user32.dll")] static extern IntPtr OpenInputDesktop(uint flags, bool inherit, uint access);
  [DllImport("user32.dll")] static extern bool CloseDesktop(IntPtr desktop);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern bool GetUserObjectInformation(IntPtr obj, int index, StringBuilder info, int length, out int needed);
  [DllImport("user32.dll")] static extern IntPtr SetThreadDpiAwarenessContext(IntPtr value);
  [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] static extern bool SetForegroundWindow(IntPtr hWnd);
  [DllImport("user32.dll")] static extern bool IsWindow(IntPtr hWnd);
  [DllImport("user32.dll")] static extern bool AttachThreadInput(uint attach, uint to, bool on);
  [DllImport("kernel32.dll")] static extern uint GetCurrentThreadId();
  [DllImport("kernel32.dll", SetLastError = true)] static extern IntPtr CreateToolhelp32Snapshot(uint flags, uint pid);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] static extern bool Process32First(IntPtr snapshot, ref PROCESSENTRY32 entry);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] static extern bool Process32Next(IntPtr snapshot, ref PROCESSENTRY32 entry);
  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr handle);
  [DllImport("dwmapi.dll")] static extern int DwmGetWindowAttribute(IntPtr hWnd, int attribute, out int value, int size);
  [DllImport("dwmapi.dll")] static extern int DwmGetWindowAttribute(IntPtr hWnd, int attribute, out RECT value, int size);

  const uint GW_HWNDNEXT = 2;
  const int GWL_EXSTYLE = -20;
  const int WS_EX_TRANSPARENT = 0x20;
  const int WS_EX_TOOLWINDOW = 0x80;
  const int WS_EX_LAYERED = 0x00080000;
  const int WS_EX_NOREDIRECTIONBITMAP = 0x00200000;
  const int WS_EX_NOACTIVATE = 0x08000000;
  const int SW_RESTORE = 9;
  const int DWMWA_EXTENDED_FRAME_BOUNDS = 9;
  const int DWMWA_CLOAKED = 14;
  const int MAX_CHAIN = 8;
  const int MAX_TEXT = 4000;
  const int MAX_DEPTH = 64;
  const int MAX_CHILDREN = 400;
  const int MAX_SCAN = 4096;
  const int MAX_VISITS = 4096;
  const int MAX_BRANCHES = 4;
  const uint TH32CS_SNAPPROCESS = 0x00000002;
  static IntPtr remembered = IntPtr.Zero;
  static readonly JavaScriptSerializer Json = new JavaScriptSerializer { MaxJsonLength = 1 << 20 };

  static bool Locked() {
    IntPtr desktop = OpenInputDesktop(0, false, 0x0001);
    if (desktop == IntPtr.Zero) return true;
    try {
      var name = new StringBuilder(256);
      int needed;
      if (!GetUserObjectInformation(desktop, 2, name, name.Capacity * 2, out needed)) return true;
      return !string.Equals(name.ToString(), "Default", StringComparison.OrdinalIgnoreCase);
    } finally { CloseDesktop(desktop); }
  }

  static Dictionary<string, object> Rect(RECT r) {
    return new Dictionary<string, object> { { "x", r.Left }, { "y", r.Top }, { "width", r.Right - r.Left }, { "height", r.Bottom - r.Top } };
  }

  static bool Shown(IntPtr hWnd, out RECT rect, bool includeMinimized) {
    rect = new RECT();
    if (!IsWindowVisible(hWnd) || (!includeMinimized && IsIconic(hWnd))) return false;
    int cloaked;
    if (DwmGetWindowAttribute(hWnd, DWMWA_CLOAKED, out cloaked, 4) == 0 && cloaked != 0) return false;
    if (includeMinimized && IsIconic(hWnd)) return true;
    if (DwmGetWindowAttribute(hWnd, DWMWA_EXTENDED_FRAME_BOUNDS, out rect, Marshal.SizeOf(typeof(RECT))) != 0 && !GetWindowRect(hWnd, out rect)) return false;
    return rect.Right > rect.Left && rect.Bottom > rect.Top;
  }

  static bool Contains(RECT r, int x, int y) { return x >= r.Left && x < r.Right && y >= r.Top && y < r.Bottom; }
  static bool Intersects(RECT a, RECT b) { return a.Left < b.Right && b.Left < a.Right && a.Top < b.Bottom && b.Top < a.Bottom; }

  static Dictionary<string, object> WindowInfo(IntPtr hWnd, uint pid, RECT rect) {
    string exe;
    string name;
    string file = "";
    using (var process = Process.GetProcessById((int)pid)) {
      name = exe = process.ProcessName;
      try {
        using (var module = process.MainModule) {
          file = module.FileName ?? "";
          if (!string.IsNullOrEmpty(module.FileVersionInfo.FileDescription)) name = module.FileVersionInfo.FileDescription;
        }
      } catch (System.ComponentModel.Win32Exception) { file = ""; }
    }
    var title = new StringBuilder(4096);
    if (GetWindowText(hWnd, title, title.Capacity) == title.Capacity - 1) throw new InvalidOperationException();
    return new Dictionary<string, object> { { "pid", (int)pid }, { "path", file }, { "appId", exe }, { "app", name }, { "title", title.ToString() }, { "frame", Rect(rect) } };
  }

  static IEnumerable<KeyValuePair<IntPtr, RECT>> Windows(int ownPid, bool includeMinimized = false) {
    IntPtr hWnd = GetTopWindow(IntPtr.Zero);
    for (int i = 0; hWnd != IntPtr.Zero && i < 4096; i++, hWnd = GetWindow(hWnd, GW_HWNDNEXT)) {
      RECT rect;
      if (!Shown(hWnd, out rect, includeMinimized)) continue;
      uint pid;
      GetWindowThreadProcessId(hWnd, out pid);
      if ((int)pid == ownPid) continue;
      yield return new KeyValuePair<IntPtr, RECT>(hWnd, rect);
    }
    if (hWnd != IntPtr.Zero) throw new InvalidOperationException();
  }

  static string Bounded(string text) {
    if (string.IsNullOrEmpty(text)) return null;
    return text.Length > MAX_TEXT ? text.Substring(0, MAX_TEXT) : text;
  }

  static Dictionary<string, object> Describe(AutomationElement element) {
    var current = element.Current;
    var item = new Dictionary<string, object> { { "role", current.ControlType.ProgrammaticName.Replace("ControlType.", "") } };
    var r = current.BoundingRectangle;
    if (!r.IsEmpty && !double.IsInfinity(r.Width)) item["frame"] = new Dictionary<string, object> { { "x", r.X }, { "y", r.Y }, { "width", r.Width }, { "height", r.Height } };
    if (current.ControlType == ControlType.Document || current.ControlType == ControlType.Window) return item;
    var name = Bounded(current.Name);
    if (name != null) item["name"] = name;
    var help = Bounded(current.HelpText);
    if (help != null) item["description"] = help;
    object pattern;
    if (element.TryGetCurrentPattern(ValuePattern.Pattern, out pattern)) {
      var value = Bounded(((ValuePattern)pattern).Current.Value);
      if (value != null && value != name) item["value"] = value;
    }
    return item;
  }

  static double Area(System.Windows.Rect r) {
    return r.IsEmpty || double.IsInfinity(r.Width) || double.IsInfinity(r.Height) ? double.PositiveInfinity : r.Width * r.Height;
  }

  static bool BelongsToProcess(int childPid, int ownerPid, int ownPid) {
    if (childPid <= 0 || childPid == ownPid) return false;
    if (childPid == ownerPid) return true;
    IntPtr snap = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
    if (snap == IntPtr.Zero || snap == new IntPtr(-1)) return false;
    try {
      var parents = new Dictionary<int, int>();
      var entry = new PROCESSENTRY32 { dwSize = (uint)Marshal.SizeOf(typeof(PROCESSENTRY32)) };
      if (Process32First(snap, ref entry)) {
        do { parents[(int)entry.th32ProcessID] = (int)entry.th32ParentProcessID; }
        while (Process32Next(snap, ref entry));
      }
      int cur = childPid;
      for (int hop = 0; hop < 8; hop++) {
        int parent;
        if (!parents.TryGetValue(cur, out parent) || parent <= 0 || parent == cur) return false;
        if (parent == ownPid) return false;
        if (parent == ownerPid) return true;
        cur = parent;
      }
      return false;
    } finally { CloseHandle(snap); }
  }

  static AutomationElement Deepest(AutomationElement root, int x, int y) {
    var point = new System.Windows.Point(x, y);
    int visits = 0;
    return Descend(root, point, x, y, 0, ref visits);
  }

  static AutomationElement Descend(AutomationElement element, System.Windows.Point point, int x, int y, int depth, ref int visits) {
    if (depth >= MAX_DEPTH) throw new InvalidOperationException();
    var walker = TreeWalker.ControlViewWalker;
    var matches = new List<KeyValuePair<AutomationElement, double>>();
    AutomationElement child;
    try { child = walker.GetFirstChild(element); } catch (ElementNotAvailableException) { return element; }
    for (int i = 0; child != null; i++) {
      if (i >= MAX_CHILDREN && matches.Count > 0) break;
      if (i >= MAX_SCAN || visits >= MAX_VISITS) throw new InvalidOperationException();
      visits++;
      try {
        var current = child.Current;
        var r = current.BoundingRectangle;
        if (!r.IsEmpty && r.Contains(point) && x < r.Right && y < r.Bottom && !current.IsOffscreen) {
          matches.Add(new KeyValuePair<AutomationElement, double>(child, Area(r)));
        }
      } catch (ElementNotAvailableException) { }
      try { child = walker.GetNextSibling(child); } catch (ElementNotAvailableException) { break; }
    }
    if (matches.Count == 0) return element;
    if (matches.Count == 1) return Descend(matches[0].Key, point, x, y, depth + 1, ref visits);
    // Reverse first so later siblings (higher z-order) win equal-area ties, then try smallest boxes first.
    matches.Reverse();
    matches.Sort((a, b) => a.Value.CompareTo(b.Value));
    AutomationElement best = null;
    double bestArea = double.PositiveInfinity;
    int limit = Math.Min(matches.Count, MAX_BRANCHES);
    for (int i = 0; i < limit; i++) {
      if (best != null && visits >= MAX_VISITS) break;
      AutomationElement candidate;
      try { candidate = Descend(matches[i].Key, point, x, y, depth + 1, ref visits); }
      catch (InvalidOperationException) { if (best != null) break; throw; }
      double area;
      try { area = Area(candidate.Current.BoundingRectangle); } catch (ElementNotAvailableException) { continue; }
      if (best == null || area < bestArea) { best = candidate; bestArea = area; }
      if (area < matches[i].Value * 0.5) break;
    }
    return best ?? element;
  }

  public static string Handle(string line, int ownPid) {
    var request = Json.DeserializeObject(line) as Dictionary<string, object>;
    if (request == null || !request.ContainsKey("id") || !request.ContainsKey("op")) return null;
    var id = Convert.ToInt32(request["id"]);
    var reply = new Dictionary<string, object> { { "id", id } };
    try {
      if (SetThreadDpiAwarenessContext(new IntPtr(-4)) == IntPtr.Zero) throw new InvalidOperationException();
      if (Locked()) { reply["status"] = "locked"; return Json.Serialize(reply); }
      string op = Convert.ToString(request["op"]);
      if (op == "hit") Hit(reply, Convert.ToInt32(request["x"]), Convert.ToInt32(request["y"]), ownPid);
      else if (op == "highlight") Highlight(reply, Convert.ToInt32(request["pid"]), Convert.ToString(request["label"]), Convert.ToString(request["window"]), ownPid);
      else if (op == "windows") ListWindows(reply, request, ownPid);
      else if (op == "openMaps") OpenMaps(reply, request, ownPid);
      else if (op == "switchApp") SwitchApp(reply, Convert.ToString(request["name"]), ownPid);
      else if (op == "front") Front(reply, ownPid);
      else if (op == "restore") Restore(reply);
      else reply["status"] = "unsupported";
    } catch (Exception) { reply["status"] = "error"; }
    return Json.Serialize(reply);
  }

  static bool ClickThrough(IntPtr hWnd) {
    int ex = GetWindowLong(hWnd, GWL_EXSTYLE);
    return (ex & WS_EX_TRANSPARENT) != 0 && (ex & (WS_EX_LAYERED | WS_EX_NOREDIRECTIONBITMAP)) != 0;
  }

  static void Hit(Dictionary<string, object> reply, int x, int y, int ownPid) {
    IntPtr top = IntPtr.Zero;
    RECT frame = new RECT();
    bool ambiguous = false;
    foreach (var window in Windows(ownPid)) {
      if (!Contains(window.Value, x, y)) continue;
      if (ClickThrough(window.Key)) continue;
      int ex = GetWindowLong(window.Key, GWL_EXSTYLE);
      if ((ex & (WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE | WS_EX_TRANSPARENT)) != 0) ambiguous = true;
      top = window.Key; frame = window.Value; break;
    }
    if (top == IntPtr.Zero) { reply["status"] = "none"; return; }
    uint pid;
    GetWindowThreadProcessId(top, out pid);
    if (ambiguous) { reply["status"] = "ambiguous"; return; }
    reply["window"] = WindowInfo(top, pid, frame);
    var root = AutomationElement.FromHandle(top);
    var element = Deepest(root, x, y);
    if (!BelongsToProcess(element.Current.ProcessId, (int)pid, ownPid)) { reply["status"] = "error"; return; }
    var chain = new List<AutomationElement>();
    var walker = TreeWalker.ControlViewWalker;
    var at = element;
    for (int depth = 0; at != null && depth <= MAX_DEPTH; depth++, at = walker.GetParent(at)) {
      if (at.Current.IsPassword) {
        reply["chain"] = new object[] { new Dictionary<string, object> { { "protected", true } } };
        reply["status"] = "ok";
        return;
      }
      if (Automation.Compare(at, root)) break;
      if (at.Current.ControlType == ControlType.Document) reply["pageTitle"] = Bounded(at.Current.Name);
      if (chain.Count < MAX_CHAIN) chain.Add(at);
    }
    if (at == null || !Automation.Compare(at, root)) { reply["status"] = "error"; return; }
    reply["chain"] = chain.ConvertAll(Describe);
    reply["status"] = "ok";
  }

  static void Highlight(Dictionary<string, object> reply, int target, string label, string title, int ownPid) {
    reply["status"] = "none";
    var above = new List<RECT>();
    foreach (var window in Windows(ownPid)) {
      if (ClickThrough(window.Key)) continue;
      uint pid;
      GetWindowThreadProcessId(window.Key, out pid);
      if ((int)pid != target) { above.Add(window.Value); continue; }
      var actual = new StringBuilder(514);
      GetWindowText(window.Key, actual, actual.Capacity);
      // Empty is an exact title too. The duplicate check below still requires a unique match.
      if (actual.ToString() != title) { above.Add(window.Value); continue; }
      foreach (var other in Windows(ownPid)) {
        if (other.Key == window.Key) continue;
        uint owner;
        GetWindowThreadProcessId(other.Key, out owner);
        if ((int)owner != target) continue;
        actual.Clear();
        GetWindowText(other.Key, actual, actual.Capacity);
        if (actual.ToString() == title) return;
      }
      var named = new PropertyCondition(AutomationElement.NameProperty, label);
      var matches = AutomationElement.FromHandle(window.Key).FindAll(TreeScope.Descendants, named);
      if (matches.Count != 1) return;
      var item = matches[0].Current;
      var r = item.BoundingRectangle;
      if (item.IsPassword || item.IsOffscreen || !BelongsToProcess(item.ProcessId, target, ownPid) || r.IsEmpty) return;
      int x = (int)(r.X + r.Width / 2), y = (int)(r.Y + r.Height / 2);
      if (!Contains(window.Value, x, y) || above.Exists(box => Contains(box, x, y))) return;
      reply["frame"] = new Dictionary<string, object> { { "x", r.X }, { "y", r.Y }, { "width", r.Width }, { "height", r.Height } };
      reply["status"] = "ok";
      return;
    }
  }

  static void OpenMaps(Dictionary<string, object> reply, Dictionary<string, object> request, int ownPid) {
    reply["status"] = "none";
    string url = "https://www.google.com/maps";
    object route;
    if (request.TryGetValue("route", out route)) {
      var points = route as Dictionary<string, object>;
      if (points == null) return;
      string origin = points["origin"] as string, destination = points["destination"] as string;
      if (string.IsNullOrWhiteSpace(origin) || string.IsNullOrWhiteSpace(destination) ||
          origin.Length > 120 || destination.Length > 120) return;
      url += "/dir/?api=1&origin=" + Uri.EscapeDataString(origin) + "&destination=" + Uri.EscapeDataString(destination);
    }
    foreach (var folder in new[] { Environment.SpecialFolder.ProgramFiles, Environment.SpecialFolder.ProgramFilesX86, Environment.SpecialFolder.LocalApplicationData }) {
      string root = Environment.GetFolderPath(folder);
      if (string.IsNullOrEmpty(root)) continue;
      string chrome = System.IO.Path.Combine(root, @"Google\Chrome\Application\chrome.exe");
      if (!System.IO.File.Exists(chrome)) continue;
      if (Locked()) return;
      using (Process.Start(new ProcessStartInfo(chrome, url) { UseShellExecute = false })) {
        var timer = Stopwatch.StartNew();
        do {
          if (Locked()) return;
          SwitchApp(reply, "chrome", ownPid, chrome);
          if (reply.ContainsKey("pid")) return;
          System.Threading.Thread.Sleep(50);
        } while (timer.ElapsedMilliseconds < 2000);
      }
      return;
    }
  }

  static void SwitchApp(Dictionary<string, object> reply, string name, int ownPid, string path = null) {
    reply["status"] = "none";
    IntPtr target = IntPtr.Zero;
    uint selected = 0;
    foreach (var pair in Windows(ownPid, includeMinimized: true)) {
      uint pid;
      GetWindowThreadProcessId(pair.Key, out pid);
      if (pid == 0) continue;
      if (pid == selected) {
        if (IsIconic(target) && !IsIconic(pair.Key)) target = pair.Key;
        continue;
      }
      Dictionary<string, object> info;
      try { info = WindowInfo(pair.Key, pid, pair.Value); }
      catch (ArgumentException) { continue; }
      if (path != null && !string.Equals((string)info["path"], path, StringComparison.OrdinalIgnoreCase)) continue;
      if (!string.Equals((string)info["app"], name, StringComparison.OrdinalIgnoreCase) &&
          !string.Equals((string)info["appId"], name, StringComparison.OrdinalIgnoreCase)) continue;
      if (selected != 0) return;
      selected = pid;
      target = pair.Key;
      reply["appId"] = info["appId"];
      reply["app"] = info["app"];
      reply["pid"] = info["pid"];
    }
    if (selected == 0 || Locked()) return;
    if (IsIconic(target)) {
      if (!ShowWindowAsync(target, SW_RESTORE)) return;
      var timer = Stopwatch.StartNew();
      while (IsIconic(target) && timer.ElapsedMilliseconds < 500) System.Threading.Thread.Sleep(10);
    }
    uint owner;
    GetWindowThreadProcessId(target, out owner);
    if (owner == selected && !IsIconic(target) && !Locked()) Activate(reply, target);
  }

  static void Front(Dictionary<string, object> reply, int ownPid) {
    IntPtr front = GetForegroundWindow();
    uint pid;
    uint thread = GetWindowThreadProcessId(front, out pid);
    remembered = thread != 0 && pid != (uint)ownPid ? front : IntPtr.Zero;
    reply["status"] = "ok";
  }

  static void Restore(Dictionary<string, object> reply) {
    IntPtr target = remembered;
    remembered = IntPtr.Zero;
    if (target == IntPtr.Zero || !IsWindow(target) || IsIconic(target)) { reply["status"] = "none"; return; }
    Activate(reply, target);
  }

  static void Activate(Dictionary<string, object> reply, IntPtr target) {
    uint pid;
    uint front = GetWindowThreadProcessId(GetForegroundWindow(), out pid);
    uint own = GetCurrentThreadId();
    bool attached = front != 0 && front != own && AttachThreadInput(own, front, true);
    try { reply["status"] = SetForegroundWindow(target) ? "ok" : "error"; }
    finally { if (attached) AttachThreadInput(own, front, false); }
  }

  static bool Guarded(IntPtr hWnd, RECT area) {
    try {
      var password = new PropertyCondition(AutomationElement.IsPasswordProperty, true);
      foreach (AutomationElement field in AutomationElement.FromHandle(hWnd).FindAll(TreeScope.Descendants, password)) {
        var r = field.Current.BoundingRectangle;
        if (!r.IsEmpty && r.Left < area.Right && area.Left < r.Right && r.Top < area.Bottom && area.Top < r.Bottom) return true;
      }
    } catch (ElementNotAvailableException) { return true; }
    return false;
  }

  static void ListWindows(Dictionary<string, object> reply, Dictionary<string, object> request, int ownPid) {
    var area = new RECT();
    area.Left = Convert.ToInt32(request["x"]);
    area.Top = Convert.ToInt32(request["y"]);
    area.Right = area.Left + Convert.ToInt32(request["width"]);
    area.Bottom = area.Top + Convert.ToInt32(request["height"]);
    var found = new List<object>();
    foreach (var window in Windows(ownPid)) {
      if (!Intersects(window.Value, area)) continue;
      uint pid;
      GetWindowThreadProcessId(window.Key, out pid);
      var info = WindowInfo(window.Key, pid, window.Value);
      if (Guarded(window.Key, area)) info["protected"] = true;
      found.Add(info);
      if (found.Count > 512) { reply["status"] = "error"; return; }
    }
    reply["windows"] = found;
    reply["status"] = "ok";
  }
}
"@

while ($null -ne ($line = [Console]::In.ReadLine())) {
  if ($line.Length -gt 4096) { continue }
  $reply = [RakazoPoint]::Handle($line, $OwnPid)
  if ($null -ne $reply) { [Console]::Out.WriteLine($reply); [Console]::Out.Flush() }
}
