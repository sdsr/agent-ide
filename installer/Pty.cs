// Ai-De.Pty.exe: runs a shell in a Windows pseudo console (ConPTY) for the app's terminal tab. C# 5 (the csc.exe
// that ships with Windows), no other dependencies.
//
//   Ai-De.Pty.exe <cols> <rows> <cwd> <command line>
//
// stdout: the pseudo console's output as is (UTF-8 with VT sequences).
// stdin:  frames of [type: 1 byte][length: 4 bytes LE][payload]. Type 0 is input for the shell (UTF-8), type 1 resizes
//         (payload: cols, rows as 2-byte LE numbers), type 2 asks how many programs run in the terminal.
// stderr: "programs <n>" as the answer to type 2 (the shell itself counts), and errors.
// The shell and everything it starts run in a job object that ends with this process, so closing stdin, killing this
// process or its exit leaves nothing behind. The exit code is the shell's.
using System;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using Microsoft.Win32.SafeHandles;

static class Pty
{
    [StructLayout(LayoutKind.Sequential)]
    struct COORD { public short X; public short Y; }

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    struct STARTUPINFO
    {
        public int cb;
        public string lpReserved, lpDesktop, lpTitle;
        public int dwX, dwY, dwXSize, dwYSize, dwXCountChars, dwYCountChars, dwFillAttribute, dwFlags;
        public short wShowWindow, cbReserved2;
        public IntPtr lpReserved2, hStdInput, hStdOutput, hStdError;
    }

    [StructLayout(LayoutKind.Sequential)]
    struct STARTUPINFOEX { public STARTUPINFO StartupInfo; public IntPtr lpAttributeList; }

    [StructLayout(LayoutKind.Sequential)]
    struct PROCESS_INFORMATION { public IntPtr hProcess, hThread; public int dwProcessId, dwThreadId; }

    [StructLayout(LayoutKind.Sequential)]
    struct JOBOBJECT_BASIC_LIMIT_INFORMATION
    {
        public long PerProcessUserTimeLimit, PerJobUserTimeLimit;
        public uint LimitFlags;
        public UIntPtr MinimumWorkingSetSize, MaximumWorkingSetSize;
        public uint ActiveProcessLimit;
        public UIntPtr Affinity;
        public uint PriorityClass, SchedulingClass;
    }

    [StructLayout(LayoutKind.Sequential)]
    struct IO_COUNTERS { public ulong a, b, c, d, e, f; }

    [StructLayout(LayoutKind.Sequential)]
    struct JOBOBJECT_EXTENDED_LIMIT_INFORMATION
    {
        public JOBOBJECT_BASIC_LIMIT_INFORMATION Basic;
        public IO_COUNTERS Io;
        public UIntPtr ProcessMemoryLimit, JobMemoryLimit, PeakProcessMemoryUsed, PeakJobMemoryUsed;
    }

    [StructLayout(LayoutKind.Sequential)]
    struct JOBOBJECT_BASIC_ACCOUNTING_INFORMATION
    {
        public long TotalUserTime, TotalKernelTime, ThisPeriodTotalUserTime, ThisPeriodTotalKernelTime;
        public uint TotalPageFaultCount, TotalProcesses, ActiveProcesses, TotalTerminatedProcesses;
    }

    [DllImport("kernel32.dll", SetLastError = true)]
    static extern int CreatePseudoConsole(COORD size, SafeFileHandle hInput, SafeFileHandle hOutput, uint dwFlags, out IntPtr phPC);
    [DllImport("kernel32.dll")]
    static extern int ResizePseudoConsole(IntPtr hPC, COORD size);
    [DllImport("kernel32.dll")]
    static extern void ClosePseudoConsole(IntPtr hPC);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool CreatePipe(out SafeFileHandle hReadPipe, out SafeFileHandle hWritePipe, IntPtr lpPipeAttributes, int nSize);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool InitializeProcThreadAttributeList(IntPtr lpAttributeList, int dwAttributeCount, int dwFlags, ref IntPtr lpSize);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool UpdateProcThreadAttribute(IntPtr lpAttributeList, uint dwFlags, IntPtr attribute, IntPtr lpValue, IntPtr cbSize, IntPtr lpPreviousValue, IntPtr lpReturnSize);
    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    static extern bool CreateProcessW(string lpApplicationName, StringBuilder lpCommandLine, IntPtr lpProcessAttributes, IntPtr lpThreadAttributes, bool bInheritHandles, uint dwCreationFlags, IntPtr lpEnvironment, string lpCurrentDirectory, ref STARTUPINFOEX lpStartupInfo, out PROCESS_INFORMATION lpProcessInformation);
    [DllImport("kernel32.dll")]
    static extern uint ResumeThread(IntPtr hThread);
    [DllImport("kernel32.dll")]
    static extern uint WaitForSingleObject(IntPtr h, uint ms);
    [DllImport("kernel32.dll")]
    static extern bool GetExitCodeProcess(IntPtr h, out uint code);
    [DllImport("kernel32.dll")]
    static extern bool TerminateProcess(IntPtr h, uint code);
    [DllImport("kernel32.dll")]
    static extern bool CloseHandle(IntPtr h);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)]
    static extern IntPtr CreateJobObject(IntPtr attrs, string name);
    [DllImport("kernel32.dll")]
    static extern bool SetInformationJobObject(IntPtr job, int infoClass, ref JOBOBJECT_EXTENDED_LIMIT_INFORMATION info, int length);
    [DllImport("kernel32.dll")]
    static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
    [DllImport("kernel32.dll")]
    static extern bool QueryInformationJobObject(IntPtr job, int infoClass, out JOBOBJECT_BASIC_ACCOUNTING_INFORMATION info, int length, IntPtr returned);

    const uint EXTENDED_STARTUPINFO_PRESENT = 0x00080000;
    const uint CREATE_SUSPENDED = 0x00000004;
    const int STARTF_USESTDHANDLES = 0x00000100;
    const int PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE = 0x00020016;
    const uint JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x2000;

    static IntPtr pc;
    static readonly object pcLock = new object();

    static COORD Size(int cols, int rows)
    {
        COORD c;
        c.X = (short)Math.Max(2, Math.Min(1000, cols));
        c.Y = (short)Math.Max(1, Math.Min(500, rows));
        return c;
    }

    static int Main(string[] args)
    {
        if (args.Length < 4)
        {
            Console.Error.WriteLine("usage: Ai-De.Pty.exe <cols> <rows> <cwd> <command line>");
            return 2;
        }
        int cols, rows;
        if (!int.TryParse(args[0], out cols) || !int.TryParse(args[1], out rows))
        {
            Console.Error.WriteLine("cols and rows must be numbers");
            return 2;
        }

        SafeFileHandle inRead, inWrite, outRead, outWrite;
        if (!CreatePipe(out inRead, out inWrite, IntPtr.Zero, 0) || !CreatePipe(out outRead, out outWrite, IntPtr.Zero, 0))
        {
            Console.Error.WriteLine("CreatePipe failed: " + Marshal.GetLastWin32Error());
            return 3;
        }
        int hr = CreatePseudoConsole(Size(cols, rows), inRead, outWrite, 0, out pc);
        if (hr != 0)
        {
            Console.Error.WriteLine("CreatePseudoConsole failed: 0x" + hr.ToString("X8") + " (Windows 10 1809 or later is needed)");
            return 3;
        }

        IntPtr listSize = IntPtr.Zero;
        InitializeProcThreadAttributeList(IntPtr.Zero, 1, 0, ref listSize);
        IntPtr list = Marshal.AllocHGlobal(listSize);
        if (!InitializeProcThreadAttributeList(list, 1, 0, ref listSize) ||
            !UpdateProcThreadAttribute(list, 0, (IntPtr)PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE, pc, (IntPtr)IntPtr.Size, IntPtr.Zero, IntPtr.Zero))
        {
            Console.Error.WriteLine("attribute list failed: " + Marshal.GetLastWin32Error());
            return 3;
        }

        STARTUPINFOEX si = new STARTUPINFOEX();
        si.StartupInfo.cb = Marshal.SizeOf(typeof(STARTUPINFOEX));
        // Our own stdio is the app's pipes: the shell must not inherit them, only the pseudo console.
        si.StartupInfo.dwFlags = STARTF_USESTDHANDLES;
        si.lpAttributeList = list;
        PROCESS_INFORMATION pi;
        string cwd = Directory.Exists(args[2]) ? args[2] : null;
        if (!CreateProcessW(null, new StringBuilder(args[3]), IntPtr.Zero, IntPtr.Zero, false, EXTENDED_STARTUPINFO_PRESENT | CREATE_SUSPENDED, IntPtr.Zero, cwd, ref si, out pi))
        {
            Console.Error.WriteLine("CreateProcess failed: " + Marshal.GetLastWin32Error() + " (" + args[3] + ")");
            return 3;
        }
        IntPtr job = CreateJobObject(IntPtr.Zero, null);
        if (job != IntPtr.Zero)
        {
            JOBOBJECT_EXTENDED_LIMIT_INFORMATION info = new JOBOBJECT_EXTENDED_LIMIT_INFORMATION();
            info.Basic.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
            SetInformationJobObject(job, 9, ref info, Marshal.SizeOf(typeof(JOBOBJECT_EXTENDED_LIMIT_INFORMATION)));
            AssignProcessToJobObject(job, pi.hProcess);
        }
        ResumeThread(pi.hThread);
        CloseHandle(pi.hThread);
        // The pseudo console holds its own ends now.
        inRead.Dispose();
        outWrite.Dispose();

        Stream stdout = Console.OpenStandardOutput();
        Thread reader = new Thread(delegate ()
        {
            byte[] buf = new byte[16384];
            try
            {
                using (FileStream fs = new FileStream(outRead, FileAccess.Read, 1, false))
                {
                    int n;
                    while ((n = fs.Read(buf, 0, buf.Length)) > 0)
                    {
                        stdout.Write(buf, 0, n);
                        stdout.Flush();
                    }
                }
            }
            catch (IOException) { }
        });
        reader.IsBackground = true;
        reader.Start();

        FileStream input = new FileStream(inWrite, FileAccess.Write, 1, false);
        IntPtr proc = pi.hProcess;
        Thread writer = new Thread(delegate ()
        {
            Stream stdin = Console.OpenStandardInput();
            byte[] head = new byte[5];
            try
            {
                while (ReadFull(stdin, head, 5))
                {
                    int len = BitConverter.ToInt32(head, 1);
                    if (len < 0 || len > (1 << 20)) break;
                    byte[] body = new byte[len];
                    if (!ReadFull(stdin, body, len)) break;
                    if (head[0] == 0)
                    {
                        input.Write(body, 0, len);
                        input.Flush();
                    }
                    else if (head[0] == 1 && len >= 4)
                    {
                        lock (pcLock) if (pc != IntPtr.Zero) ResizePseudoConsole(pc, Size(BitConverter.ToUInt16(body, 0), BitConverter.ToUInt16(body, 2)));
                    }
                    else if (head[0] == 2)
                    {
                        JOBOBJECT_BASIC_ACCOUNTING_INFORMATION count;
                        if (job != IntPtr.Zero && QueryInformationJobObject(job, 1, out count, Marshal.SizeOf(typeof(JOBOBJECT_BASIC_ACCOUNTING_INFORMATION)), IntPtr.Zero))
                            Console.Error.WriteLine("programs " + count.ActiveProcesses);
                    }
                }
            }
            catch (IOException) { }
            // The app went away or closed the terminal: end the shell (the job ends what it started).
            TerminateProcess(proc, 1);
        });
        writer.IsBackground = true;
        writer.Start();

        WaitForSingleObject(pi.hProcess, 0xFFFFFFFF);
        uint code;
        GetExitCodeProcess(pi.hProcess, out code);
        // Closing the pseudo console ends its output pipe, so the reader drains what is left and stops.
        lock (pcLock)
        {
            ClosePseudoConsole(pc);
            pc = IntPtr.Zero;
        }
        reader.Join(2000);
        if (job != IntPtr.Zero) CloseHandle(job);
        return (int)code;
    }

    static bool ReadFull(Stream s, byte[] buf, int len)
    {
        int got = 0;
        while (got < len)
        {
            int n = s.Read(buf, got, len - got);
            if (n <= 0) return false;
            got += n;
        }
        return true;
    }
}
