// Shared helpers for the Ai-De launcher and installer. C# 5 (the csc.exe that ships with Windows).
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Text;

static class Common
{
    /// <summary>The name people see: window titles, shortcuts, the installed-apps entry.</summary>
    public const string AppName = "Ai-De";
    /// <summary>The name in paths and keys (install folder, uninstall key).</summary>
    public const string AppId = "Ai-De";
    /// <summary>AppId up to 0.6.4. Setup replaces an install under this name.</summary>
    public const string OldAppId = "AgentIDE";

    public static bool Has(string[] args, string flag)
    {
        foreach (string a in args) if (string.Equals(a, flag, StringComparison.OrdinalIgnoreCase)) return true;
        return false;
    }

    public static string Opt(string[] args, string prefix)
    {
        foreach (string a in args)
            if (a.StartsWith(prefix, StringComparison.OrdinalIgnoreCase)) return a.Substring(prefix.Length).Trim('"');
        return null;
    }

    /// <summary>Arguments after a lone "--".</summary>
    public static string[] Rest(string[] args)
    {
        int i = Array.IndexOf(args, "--");
        if (i < 0) return new string[0];
        string[] r = new string[args.Length - i - 1];
        Array.Copy(args, i + 1, r, 0, r.Length);
        return r;
    }

    /// <summary>Quotes one argument the way CommandLineToArgvW and the C runtime read it back.</summary>
    public static string Quote(string s)
    {
        if (s.Length > 0 && s.IndexOfAny(new char[] { ' ', '\t', '"' }) < 0) return s;
        StringBuilder sb = new StringBuilder("\"");
        int bs = 0;
        foreach (char c in s)
        {
            if (c == '\\') { bs++; continue; }
            if (c == '"') { sb.Append('\\', bs * 2 + 1); sb.Append('"'); bs = 0; continue; }
            sb.Append('\\', bs); bs = 0; sb.Append(c);
        }
        sb.Append('\\', bs * 2);
        sb.Append('"');
        return sb.ToString();
    }

    public static string JoinArgs(IEnumerable<string> args)
    {
        StringBuilder sb = new StringBuilder();
        foreach (string a in args) { if (sb.Length > 0) sb.Append(' '); sb.Append(Quote(a)); }
        return sb.ToString();
    }

    /// <summary>In the data folder while a server runs; one that is still there at the next start means it crashed (src/server/lastrun.ts).</summary>
    public const string RunningMark = @"logs\running.json";

    /// <summary>
    /// The file the server with this process id keeps in its data folder (RunningMark, or server.json once it answers);
    /// null when there is none. Where the data folder may be: findDataDir in src/server/index.ts.
    /// </summary>
    public static string NoteOf(int pid, string name)
    {
        string set = Environment.GetEnvironmentVariable("AI_DE_DATA_DIR");
        string roaming = Environment.GetEnvironmentVariable("APPDATA") ?? "";
        foreach (string dir in string.IsNullOrEmpty(set) ? new string[] { Path.Combine(roaming, "Ai-De"), Path.Combine(roaming, "agent-ide") } : new string[] { set })
        {
            string file = Path.Combine(dir, name);
            try { if (File.Exists(file) && File.ReadAllText(file).StartsWith("{\"pid\":" + pid + ",", StringComparison.Ordinal)) return file; }
            catch { /* being written */ }
        }
        return null;
    }

    /// <summary>Stops Ai-De servers that run from this install (they hold files open). Returns how many were stopped.</summary>
    public static int StopNodeIn(string installDir)
    {
        string node = Path.GetFullPath(Path.Combine(installDir, "runtime", "node.exe"));
        int n = 0;
        foreach (Process p in Process.GetProcessesByName("node"))
        {
            try
            {
                string file = p.MainModule.FileName;
                if (!string.Equals(Path.GetFullPath(file), node, StringComparison.OrdinalIgnoreCase)) continue;
                // taskkill /T also ends the agent processes the server started.
                int id = p.Id;
                Process k = Process.Start(new ProcessStartInfo("taskkill.exe", "/PID " + p.Id + " /T /F") { CreateNoWindow = true, UseShellExecute = false });
                k.WaitForExit(15000);
                // Ended on purpose: the next start must not take it for a crash.
                string mark = p.WaitForExit(15000) ? NoteOf(id, RunningMark) : null;
                if (mark != null) try { File.Delete(mark); } catch { }
                n++;
            }
            catch { /* another user's process, or already gone */ }
        }
        return n;
    }

    public static bool AnyNodeIn(string installDir)
    {
        string node = Path.GetFullPath(Path.Combine(installDir, "runtime", "node.exe"));
        foreach (Process p in Process.GetProcessesByName("node"))
        {
            try { if (string.Equals(Path.GetFullPath(p.MainModule.FileName), node, StringComparison.OrdinalIgnoreCase)) return true; }
            catch { }
        }
        return false;
    }

    /// <summary>The app's own window, in the install's window\ folder.</summary>
    public const string WindowExe = "Ai-De.Window.exe";

    /// <summary>App windows that run from this install. Matched by path, never by name alone: another install may be open.</summary>
    static List<Process> WindowsIn(string installDir)
    {
        List<Process> found = new List<Process>();
        foreach (string name in new string[] { WindowExe, OldAppId + ".Window.exe" })
        {
            string exe = Path.GetFullPath(Path.Combine(installDir, "window", name));
            foreach (Process p in Process.GetProcessesByName(Path.GetFileNameWithoutExtension(name)))
            {
                try { if (string.Equals(Path.GetFullPath(p.MainModule.FileName), exe, StringComparison.OrdinalIgnoreCase)) found.Add(p); }
                catch { /* another user's process, or already gone */ }
            }
        }
        return found;
    }

    public static bool AnyWindowIn(string installDir)
    {
        return WindowsIn(installDir).Count > 0;
    }

    /// <summary>Closes this install's app windows (they hold window\ open), as the close button would. Returns how many.</summary>
    public static int CloseWindowsIn(string installDir)
    {
        List<Process> found = WindowsIn(installDir);
        foreach (Process p in found) { try { p.CloseMainWindow(); } catch { } }
        foreach (Process p in found)
        {
            try { if (!p.WaitForExit(5000)) { p.Kill(); p.WaitForExit(5000); } }
            catch { }
        }
        return found.Count;
    }

    public static Dictionary<string, string> ReadIni(string file)
    {
        Dictionary<string, string> d = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
        if (!File.Exists(file)) return d;
        foreach (string line in File.ReadAllLines(file, Encoding.UTF8))
        {
            int i = line.IndexOf('=');
            if (i > 0) d[line.Substring(0, i).Trim()] = line.Substring(i + 1).Trim();
        }
        return d;
    }
}
