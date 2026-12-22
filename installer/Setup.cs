// Ai-De-Setup-x.y.z.exe: a per-user installer. The app (Node runtime, server, UI, node_modules) is a zip
// appended to this exe: [exe][zip][version: 32 bytes][zip length: int64][magic: 8 bytes].
//   (no args)          ask, install to %LOCALAPPDATA%\Programs\Ai-De, add Start menu and desktop shortcuts
//   /S                 no questions
//   /dir=PATH          install folder
//   /shortcuts=PATH    put the shortcut in PATH instead of Start menu + desktop ("none": no shortcut)
//   /regname=NAME      uninstall entry name (default Ai-De); /noreg skips it
//   /replaces=PATH     an install under the app's earlier name to remove (default, without /dir=: Programs\AgentIDE)
//   /update            replace the app files only (used by the in-app updater)
//   /wait=PID          wait for that process to exit first
//   /relaunch -- ARGS  start Ai-De.exe ARGS when done
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.IO.Compression;
using System.Reflection;
using System.Text;
using System.Threading;
using System.Windows.Forms;
using Microsoft.Win32;

static class Setup
{
    const string Magic = "AIDEPKG1";

    static string[] Args;
    static bool Silent, Update, Relaunch, NoReg;
    /// <summary>App windows of this install were open when the install started.</summary>
    static bool HadWindows;
    static string Dir, ShortcutsOpt, RegName, Version = "?";
    /// <summary>An install under the app's earlier name that this one replaces, or null.</summary>
    static string OldDir;
    static int WaitPid;

    [STAThread]
    static int Main(string[] args)
    {
        Args = args;
        Application.EnableVisualStyles();
        Silent = Common.Has(args, "/S");
        Update = Common.Has(args, "/update");
        Relaunch = Common.Has(args, "/relaunch");
        NoReg = Common.Has(args, "/noreg");
        Dir = Common.Opt(args, "/dir=") ?? Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "Programs", Common.AppId);
        Dir = Path.GetFullPath(Dir).TrimEnd('\\');
        OldDir = Common.Opt(args, "/replaces=");
        if (OldDir == null && !Update && Common.Opt(args, "/dir=") == null) OldDir = Path.Combine(Path.GetDirectoryName(Dir), Common.OldAppId);
        // Only a folder the installer made (as in Launcher.Uninstall).
        if (OldDir != null && !(File.Exists(Path.Combine(OldDir, "install.ini")) && File.Exists(Path.Combine(OldDir, "app", "RELEASE.json")))) OldDir = null;
        ShortcutsOpt = Common.Opt(args, "/shortcuts=");
        RegName = Common.Opt(args, "/regname=") ?? Common.AppId;
        int.TryParse(Common.Opt(args, "/wait=") ?? "0", out WaitPid);

        try { Version = ReadTrailer().Version; }
        catch (Exception e) { return Fail("설치 파일이 손상됐어요: " + e.Message); }

        if (!Silent && !Update)
        {
            string msg = Common.AppName + " " + Version + " 버전을 설치할까요?\n\n설치 위치: " + Dir + "\n시작 메뉴와 바탕 화면에 바로 가기를 만들어요.";
            if (!Ui.Ask(msg, Common.AppName + " 설치", Ui.Kind.Question, true)) return 1;
        }

        if (!Update && WaitPid == 0 && (Running(Dir) || (OldDir != null && Running(OldDir))))
        {
            if (!Silent && !Ui.Ask(Common.AppName + "가 실행 중이에요. 닫고 계속할까요?\n진행 중인 대화 턴은 멈춰요.", Common.AppName + " 설치", Ui.Kind.Warning, true))
                return 1;
        }

        string error = null;
        if (Silent) { try { Install(null); } catch (Exception e) { error = e.Message; } }
        else
        {
            Label status;
            Form f = Ui.Progress(Update ? Common.AppName + "를 업데이트하는 중…" : Common.AppName + "를 설치하는 중…", out status);
            f.Shown += delegate
            {
                Thread t = new Thread(delegate ()
                {
                    try { Install(delegate (string s) { f.BeginInvoke((Action)delegate { status.Text = s; }); }); }
                    catch (Exception e) { error = e.Message; }
                    f.BeginInvoke((Action)delegate { Ui.EndProgress(f); });
                });
                t.IsBackground = true;
                t.Start();
            };
            Application.Run(f);
        }
        if (error != null) return Fail((Update ? "업데이트" : "설치") + "하지 못했어요: " + error);

        if (Relaunch) Start(RelaunchArgs());
        else if (!Silent && !Update)
        {
            if (Ui.Ask("설치했어요. 지금 " + Common.AppName + "를 실행할까요?", Common.AppName + " 설치", Ui.Kind.Info, true))
                Start(new string[0]);
        }
        return 0;
    }

    static bool Running(string dir) { return Common.AnyNodeIn(dir) || Common.AnyWindowIn(dir); }

    static int Fail(string msg)
    {
        if (!Silent) Ui.Ask(msg, Common.AppName, Ui.Kind.Error, false);
        else Console.Error.WriteLine(msg);
        // An update that failed must not leave the user without a running app.
        if (Relaunch && File.Exists(Path.Combine(Dir, "Ai-De.exe"))) Start(RelaunchArgs());
        return 2;
    }

    /// <summary>
    /// The arguments after "--", without --no-open when windows were open at the start and none is now. They were
    /// closed for the window\ swap, or ended with a server that had to be stopped: its process tree holds the windows it
    /// opened, and all windows share one WebView2 browser process, so even a window from another launch can go with it.
    /// </summary>
    static string[] RelaunchArgs()
    {
        List<string> a = new List<string>(Common.Rest(Args));
        if (HadWindows && !Common.AnyWindowIn(Dir)) a.RemoveAll(delegate (string x) { return x == "--no-open"; });
        return a.ToArray();
    }

    static void Start(string[] args)
    {
        ProcessStartInfo psi = new ProcessStartInfo(Path.Combine(Dir, "Ai-De.exe"), Common.JoinArgs(args));
        psi.UseShellExecute = false;
        psi.WorkingDirectory = Dir;
        try { Process.Start(psi); } catch { }
    }

    struct Trailer { public long Offset; public long Length; public string Version; }

    static Trailer ReadTrailer()
    {
        string self = Assembly.GetExecutingAssembly().Location;
        using (FileStream fs = new FileStream(self, FileMode.Open, FileAccess.Read, FileShare.Read))
        {
            if (fs.Length < 48) throw new InvalidDataException("데이터가 없어요");
            byte[] tail = new byte[48];
            fs.Seek(-48, SeekOrigin.End);
            ReadFully(fs, tail, 48);
            if (Encoding.ASCII.GetString(tail, 40, 8) != Magic) throw new InvalidDataException("데이터 표시가 없어요");
            long len = BitConverter.ToInt64(tail, 32);
            Trailer t;
            t.Length = len;
            t.Offset = fs.Length - 48 - len;
            t.Version = Encoding.UTF8.GetString(tail, 0, 32).TrimEnd('\0', ' ');
            if (t.Offset <= 0) throw new InvalidDataException("데이터 길이가 잘못됐어요");
            return t;
        }
    }

    static void ReadFully(Stream s, byte[] buf, int n)
    {
        int got = 0;
        while (got < n)
        {
            int r = s.Read(buf, got, n - got);
            if (r <= 0) throw new EndOfStreamException();
            got += r;
        }
    }

    static void Install(Action<string> say)
    {
        if (say == null) say = delegate { };
        HadWindows = Common.AnyWindowIn(Dir);
        if (WaitPid > 0)
        {
            say("이전 " + Common.AppName + "가 끝나기를 기다리는 중…");
            try { Process.GetProcessById(WaitPid).WaitForExit(60000); } catch { }
        }
        if (Common.AnyNodeIn(Dir) || (!Update && Common.AnyWindowIn(Dir)))
        {
            say("실행 중인 " + Common.AppName + "를 닫는 중…");
            // An update hands open windows to the new server (same port and token); an install starts over without them.
            if (!Update) Common.CloseWindowsIn(Dir);
            Common.StopNodeIn(Dir);
        }
        // Its server must be gone before the new one starts: that one moves the settings folder.
        if (OldDir != null) { Common.CloseWindowsIn(OldDir); Common.StopNodeIn(OldDir); }

        Directory.CreateDirectory(Dir);
        string staging = Path.Combine(Dir, ".staging");
        if (Directory.Exists(staging)) Directory.Delete(staging, true);
        string zip = Path.Combine(Path.GetTempPath(), "ai-de-setup-" + Guid.NewGuid().ToString("N") + ".zip");
        try
        {
            say("파일을 준비하는 중…");
            Trailer t = ReadTrailer();
            using (FileStream src = new FileStream(Assembly.GetExecutingAssembly().Location, FileMode.Open, FileAccess.Read, FileShare.Read))
            using (FileStream dst = new FileStream(zip, FileMode.Create, FileAccess.Write))
            {
                src.Seek(t.Offset, SeekOrigin.Begin);
                byte[] buf = new byte[1 << 20];
                long left = t.Length;
                while (left > 0)
                {
                    int r = src.Read(buf, 0, (int)Math.Min(buf.Length, left));
                    if (r <= 0) throw new EndOfStreamException();
                    dst.Write(buf, 0, r);
                    left -= r;
                }
            }
            say("압축을 푸는 중… (1분쯤 걸려요)");
            ZipFile.ExtractToDirectory(zip, staging);

            say("파일을 바꾸는 중…");
            // Swap whole folders so a failure halfway leaves the old version in place.
            string stamp = DateTime.Now.Ticks.ToString();
            List<string[]> moved = new List<string[]>();
            List<string> names = new List<string>(new string[] { "app", "runtime" });
            // window\ is the open windows' own exe: it is swapped only when it changed, so most updates leave them open.
            string freshWindow = Path.Combine(staging, "window");
            if (Directory.Exists(freshWindow) && !SameWindow(freshWindow, Path.Combine(Dir, "window")))
            {
                Common.CloseWindowsIn(Dir);
                names.Add("window");
            }
            try
            {
                foreach (string name in names)
                {
                    string cur = Path.Combine(Dir, name);
                    string old = cur + ".old-" + stamp;
                    if (Directory.Exists(cur)) { Directory.Move(cur, old); moved.Add(new string[] { cur, old }); }
                    Directory.Move(Path.Combine(staging, name), cur);
                }
                File.Copy(Path.Combine(staging, "Ai-De.exe"), Path.Combine(Dir, "Ai-De.exe"), true);
            }
            catch
            {
                foreach (string[] m in moved)
                {
                    // What the failed swap left at the real name must make way, or the old folder can't come back. If it
                    // can't be deleted (a scanner holds a new file), it is moved aside instead.
                    try { if (Directory.Exists(m[0])) Directory.Delete(m[0], true); }
                    catch
                    {
                        string aside = m[0] + ".failed-" + stamp;
                        try { Directory.Move(m[0], aside); DeleteLater(aside); } catch { }
                    }
                    try { Directory.Move(m[1], m[0]); } catch { }
                }
                throw;
            }
            foreach (string[] m in moved) DeleteLater(m[1]);
        }
        finally
        {
            try { File.Delete(zip); } catch { }
            try { if (Directory.Exists(staging)) Directory.Delete(staging, true); } catch { }
        }

        string ini = Path.Combine(Dir, "install.ini");
        if (!Update || !File.Exists(ini))
        {
            say("바로 가기를 만드는 중…");
            List<string> links = new List<string>();
            if (ShortcutsOpt == null)
            {
                links.Add(Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.Programs), Common.AppName + ".lnk"));
                links.Add(Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.DesktopDirectory), Common.AppName + ".lnk"));
            }
            else if (!string.Equals(ShortcutsOpt, "none", StringComparison.OrdinalIgnoreCase)) links.Add(Path.Combine(ShortcutsOpt, Common.AppName + ".lnk"));
            List<string> made = new List<string>();
            foreach (string l in links) { try { MakeShortcut(l); made.Add(l); } catch { } }
            File.WriteAllText(ini, "version=" + Version + "\r\nshortcuts=" + string.Join("|", made.ToArray()) + "\r\nregname=" + (NoReg ? "" : RegName) + "\r\n", new UTF8Encoding(false));
            if (!NoReg) WriteUninstallEntry();
            if (OldDir != null) RemoveOldInstall(made);
        }
        else
        {
            Dictionary<string, string> info = Common.ReadIni(ini);
            string reg;
            if (info.TryGetValue("regname", out reg) && reg.Length > 0)
            {
                try
                {
                    using (RegistryKey k = Registry.CurrentUser.OpenSubKey(@"Software\Microsoft\Windows\CurrentVersion\Uninstall\" + reg, true))
                        if (k != null)
                        {
                            k.SetValue("DisplayVersion", Version);
                            k.SetValue("DisplayName", Common.AppName);
                            k.SetValue("Publisher", Common.AppName);
                        }
                }
                catch { }
            }
            List<string> lines = new List<string>();
            foreach (string line in File.ReadAllLines(ini)) if (!line.StartsWith("version=")) lines.Add(line);
            lines.Insert(0, "version=" + Version);
            File.WriteAllLines(ini, lines.ToArray(), new UTF8Encoding(false));
        }
        say("끝났어요.");
    }

    /// <summary>
    /// The window\ just unpacked is the one installed: the same BUILD stamp (a hash of its sources, written by
    /// release.mjs, since csc builds differ byte for byte) and every file present with the same size.
    /// </summary>
    static bool SameWindow(string fresh, string cur)
    {
        try
        {
            string a = Path.Combine(fresh, "BUILD"), b = Path.Combine(cur, "BUILD");
            if (!File.Exists(a) || !File.Exists(b) || File.ReadAllText(a).Trim() != File.ReadAllText(b).Trim()) return false;
            foreach (string f in Directory.GetFiles(fresh))
            {
                string c = Path.Combine(cur, Path.GetFileName(f));
                if (!File.Exists(c) || new FileInfo(c).Length != new FileInfo(f).Length) return false;
            }
            return true;
        }
        catch { return false; }
    }

    /// <summary>
    /// Removes the install under the app's earlier name once the new one is in place: its shortcuts (not those just
    /// made: the names can be the same), uninstall entry and files. The settings are elsewhere; the app moves them.
    /// </summary>
    static void RemoveOldInstall(List<string> made)
    {
        Dictionary<string, string> info = Common.ReadIni(Path.Combine(OldDir, "install.ini"));
        string v;
        if (info.TryGetValue("shortcuts", out v))
            foreach (string l in v.Split('|'))
                if (l.Length > 0 && !made.Exists(delegate (string m) { return string.Equals(m, l, StringComparison.OrdinalIgnoreCase); }))
                    try { File.Delete(l); } catch { }
        if (info.TryGetValue("regname", out v) && v.Length > 0 && (NoReg || !string.Equals(v, RegName, StringComparison.OrdinalIgnoreCase)))
            try { Registry.CurrentUser.DeleteSubKeyTree(@"Software\Microsoft\Windows\CurrentVersion\Uninstall\" + v, false); } catch { }
        foreach (string name in new string[] { "app", "runtime", "window" })
        {
            string d = Path.Combine(OldDir, name);
            if (Directory.Exists(d)) DeleteLater(d);
        }
        foreach (string name in new string[] { Common.OldAppId + ".exe", "install.ini" })
            try { File.Delete(Path.Combine(OldDir, name)); } catch { }
        // Only when nothing else is in it.
        try { Directory.Delete(OldDir); } catch { }
    }

    static void DeleteLater(string dir)
    {
        try { Directory.Delete(dir, true); return; } catch { }
        try
        {
            ProcessStartInfo psi = new ProcessStartInfo("cmd.exe", "/d /c ping -n 6 127.0.0.1 >nul & rmdir /s /q \"" + dir + "\"");
            psi.CreateNoWindow = true;
            psi.UseShellExecute = false;
            psi.WorkingDirectory = Path.GetTempPath();
            Process.Start(psi);
        }
        catch { }
    }

    static void MakeShortcut(string lnk)
    {
        Directory.CreateDirectory(Path.GetDirectoryName(lnk));
        Type t = Type.GetTypeFromProgID("WScript.Shell");
        object shell = Activator.CreateInstance(t);
        object sc = t.InvokeMember("CreateShortcut", BindingFlags.InvokeMethod, null, shell, new object[] { lnk });
        Type st = sc.GetType();
        string exe = Path.Combine(Dir, "Ai-De.exe");
        st.InvokeMember("TargetPath", BindingFlags.SetProperty, null, sc, new object[] { exe });
        st.InvokeMember("WorkingDirectory", BindingFlags.SetProperty, null, sc, new object[] { Dir });
        st.InvokeMember("IconLocation", BindingFlags.SetProperty, null, sc, new object[] { exe + ",0" });
        st.InvokeMember("Description", BindingFlags.SetProperty, null, sc, new object[] { "여러 AI 에이전트와 함께 개발하기" });
        st.InvokeMember("Save", BindingFlags.InvokeMethod, null, sc, null);
    }

    static void WriteUninstallEntry()
    {
        using (RegistryKey k = Registry.CurrentUser.CreateSubKey(@"Software\Microsoft\Windows\CurrentVersion\Uninstall\" + RegName))
        {
            string exe = Path.Combine(Dir, "Ai-De.exe");
            k.SetValue("DisplayName", Common.AppName);
            k.SetValue("DisplayVersion", Version);
            k.SetValue("Publisher", Common.AppName);
            k.SetValue("InstallLocation", Dir);
            k.SetValue("DisplayIcon", exe);
            k.SetValue("UninstallString", "\"" + exe + "\" /uninstall");
            k.SetValue("QuietUninstallString", "\"" + exe + "\" /uninstall /S");
            k.SetValue("NoModify", 1, RegistryValueKind.DWord);
            k.SetValue("NoRepair", 1, RegistryValueKind.DWord);
        }
    }
}
