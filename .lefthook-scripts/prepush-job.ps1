# Runs one pre-push leg in a kill-on-close Job Object, ending the job on leg exit, owner exit, stop file or deadline; writes one outcome word (leg, deadline, stop, owner, refused, supervise-error) to -ResultFile and exits with the leg's code on leg, else 124 deadline, 125 stop file, 126 owner gone, 70 launch refused, 71 supervise error, 2 usage.
param(
    [string]$OwnerWinpid = '',
    [string]$StopFile = '',
    [string]$DeadlineS = '',
    [string]$CommandFile = '',
    [string]$ResultFile = ''
)
$ErrorActionPreference = 'Stop'

function Write-Outcome([string]$word) {
    if ($ResultFile -ne '') { [System.IO.File]::WriteAllText($ResultFile, $word, [System.Text.Encoding]::ASCII) }
}

$ownerValue = 0
$deadlineValue = 0
$usageOk = $false
try {
    $usageOk = [int]::TryParse($OwnerWinpid, [ref]$ownerValue) -and [int]::TryParse($DeadlineS, [ref]$deadlineValue) -and $ownerValue -gt 0 -and $deadlineValue -gt 0 -and $StopFile -ne '' -and $CommandFile -ne '' -and $ResultFile -ne ''
} catch {
    $usageOk = $false
}
if (-not $usageOk) {
    [Console]::Error.WriteLine('prepush-job: usage: -OwnerWinpid N -StopFile P -DeadlineS S -CommandFile F -ResultFile P')
    Write-Outcome 'refused'
    exit 2
}

$prepushJobSource = @'
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;

public static class PrepushJob
{
    const uint CREATE_SUSPENDED = 0x00000004;
    const uint CREATE_NO_WINDOW = 0x08000000;
    const uint STARTF_USESTDHANDLES = 0x00000100;
    const uint SYNCHRONIZE = 0x00100000;
    const uint PROCESS_QUERY_LIMITED_INFORMATION = 0x00001000;
    const uint WAIT_OBJECT_0 = 0x00000000;
    const uint WAIT_FAILED = 0xFFFFFFFF;
    const uint RESUME_FAILED = 0xFFFFFFFF;
    const uint ERROR_MORE_DATA = 234;
    const int JobObjectExtendedLimitInformation = 9;
    const int JobObjectBasicProcessIdList = 3;
    const uint JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x00002000;
    const int MaxPids = 512;
    const int DeadlineExit = 124;
    const int StopFileExit = 125;
    const int OwnerGoneExit = 126;
    const int LaunchFailedExit = 70;
    const int SuperviseFailedExit = 71;
    const string OutcomeLeg = "leg";
    const string OutcomeDeadline = "deadline";
    const string OutcomeStop = "stop";
    const string OutcomeOwner = "owner";
    const string OutcomeRefused = "refused";
    const string OutcomeSupervise = "supervise-error";

    [StructLayout(LayoutKind.Sequential)]
    public struct JOBOBJECT_BASIC_LIMIT_INFORMATION
    {
        public long PerProcessUserTimeLimit;
        public long PerJobUserTimeLimit;
        public uint LimitFlags;
        public UIntPtr MinimumWorkingSetSize;
        public UIntPtr MaximumWorkingSetSize;
        public uint ActiveProcessLimit;
        public UIntPtr Affinity;
        public uint PriorityClass;
        public uint SchedulingClass;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct IO_COUNTERS
    {
        public ulong ReadOperationCount;
        public ulong WriteOperationCount;
        public ulong OtherOperationCount;
        public ulong ReadTransferCount;
        public ulong WriteTransferCount;
        public ulong OtherTransferCount;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct JOBOBJECT_EXTENDED_LIMIT_INFORMATION
    {
        public JOBOBJECT_BASIC_LIMIT_INFORMATION BasicLimitInformation;
        public IO_COUNTERS IoInfo;
        public UIntPtr ProcessMemoryLimit;
        public UIntPtr JobMemoryLimit;
        public UIntPtr PeakProcessMemoryUsed;
        public UIntPtr PeakJobMemoryUsed;
    }

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    public struct STARTUPINFO
    {
        public uint cb;
        public string lpReserved;
        public string lpDesktop;
        public string lpTitle;
        public uint dwX;
        public uint dwY;
        public uint dwXSize;
        public uint dwYSize;
        public uint dwXCountChars;
        public uint dwYCountChars;
        public uint dwFillAttribute;
        public uint dwFlags;
        public ushort wShowWindow;
        public ushort cbReserved2;
        public IntPtr lpReserved2;
        public IntPtr hStdInput;
        public IntPtr hStdOutput;
        public IntPtr hStdError;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct PROCESS_INFORMATION
    {
        public IntPtr hProcess;
        public IntPtr hThread;
        public uint dwProcessId;
        public uint dwThreadId;
    }

    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    static extern IntPtr CreateJobObject(IntPtr lpJobAttributes, string lpName);

    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool SetInformationJobObject(IntPtr hJob, int infoClass, ref JOBOBJECT_EXTENDED_LIMIT_INFORMATION info, uint cb);

    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool QueryInformationJobObject(IntPtr hJob, int infoClass, IntPtr info, uint cb, out uint returnLength);

    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool AssignProcessToJobObject(IntPtr hJob, IntPtr hProcess);

    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool TerminateJobObject(IntPtr hJob, uint exitCode);

    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    static extern bool CreateProcess(string appName, StringBuilder cmdLine, IntPtr procAttr, IntPtr threadAttr, bool inheritHandles, uint flags, IntPtr env, string cwd, ref STARTUPINFO startup, out PROCESS_INFORMATION info);

    [DllImport("kernel32.dll", SetLastError = true)]
    static extern uint ResumeThread(IntPtr hThread);

    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool TerminateProcess(IntPtr hProcess, uint exitCode);

    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool GetExitCodeProcess(IntPtr hProcess, out uint exitCode);

    [DllImport("kernel32.dll", SetLastError = true)]
    static extern IntPtr OpenProcess(uint access, bool inheritHandle, uint pid);

    [DllImport("kernel32.dll", SetLastError = true)]
    static extern uint WaitForSingleObject(IntPtr handle, uint millis);

    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool CloseHandle(IntPtr handle);

    public static int RunFile(int ownerPid, string stopFile, int deadlineS, string commandFile, string resultFile)
    {
        IntPtr job = IntPtr.Zero;
        IntPtr owner = IntPtr.Zero;
        IntPtr leg = IntPtr.Zero;
        bool launched = false;
        try
        {
            if (Environment.GetEnvironmentVariable("PREPUSH_JOB_FAULT") == "createjob")
            {
                throw new InvalidOperationException("CreateJobObject refused (PREPUSH_JOB_FAULT)");
            }
            string[] argv = SplitArgv(File.ReadAllBytes(commandFile));
            if (argv.Length == 0 || !Path.IsPathRooted(argv[0]))
            {
                throw new InvalidOperationException("the leg command must start with an absolute program path");
            }
            job = CreateKillOnCloseJob();
            owner = OpenOwner(ownerPid);
            leg = StartSuspendedInJob(job, argv);
            launched = true;
            string outcome;
            int code = Watch(job, owner, leg, stopFile, deadlineS, out outcome);
            Record(resultFile, outcome);
            return code;
        }
        catch (Exception ex)
        {
            if (launched)
            {
                return Fail(resultFile, OutcomeSupervise, SuperviseFailedExit, ex.Message);
            }
            return Fail(resultFile, OutcomeRefused, LaunchFailedExit, ex.Message);
        }
        finally
        {
            if (leg != IntPtr.Zero) CloseHandle(leg);
            if (owner != IntPtr.Zero) CloseHandle(owner);
            if (job != IntPtr.Zero) CloseHandle(job);
        }
    }

    static IntPtr CreateKillOnCloseJob()
    {
        IntPtr job = CreateJobObject(IntPtr.Zero, null);
        if (job == IntPtr.Zero)
        {
            throw new InvalidOperationException("CreateJobObject failed err=" + Marshal.GetLastWin32Error());
        }
        var limits = new JOBOBJECT_EXTENDED_LIMIT_INFORMATION();
        limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        uint size = (uint)Marshal.SizeOf(typeof(JOBOBJECT_EXTENDED_LIMIT_INFORMATION));
        if (!SetInformationJobObject(job, JobObjectExtendedLimitInformation, ref limits, size))
        {
            int err = Marshal.GetLastWin32Error();
            CloseHandle(job);
            throw new InvalidOperationException("SetInformationJobObject failed err=" + err);
        }
        return job;
    }

    static IntPtr OpenOwner(int ownerPid)
    {
        IntPtr owner = OpenProcess(SYNCHRONIZE | PROCESS_QUERY_LIMITED_INFORMATION, false, (uint)ownerPid);
        if (owner == IntPtr.Zero)
        {
            throw new InvalidOperationException("owner winpid " + ownerPid + " cannot be watched err=" + Marshal.GetLastWin32Error());
        }
        return owner;
    }

    [DllImport("kernel32.dll", SetLastError = true)]
    static extern IntPtr GetStdHandle(int which);

    [StructLayout(LayoutKind.Sequential)]
    public struct SECURITY_ATTRIBUTES
    {
        public uint nLength;
        public IntPtr lpSecurityDescriptor;
        public bool bInheritHandle;
    }

    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    static extern IntPtr CreateFile(string name, uint access, uint share, ref SECURITY_ATTRIBUTES security, uint disposition, uint flags, IntPtr template);

    const uint GENERIC_READ = 0x80000000;
    const uint GENERIC_WRITE = 0x40000000;
    const uint FILE_SHARE_READ = 0x00000001;
    const uint FILE_SHARE_WRITE = 0x00000002;
    const uint OPEN_EXISTING = 3;

    static IntPtr nulHandle = IntPtr.Zero;

    // A NULL or invalid std handle (a service or Scheduled Task may have none) is replaced by an inheritable handle on NUL.
    static IntPtr NulHandle()
    {
        if (nulHandle != IntPtr.Zero)
        {
            return nulHandle;
        }
        if (Environment.GetEnvironmentVariable("PREPUSH_JOB_FAULT") == "nulhandle")
        {
            throw new InvalidOperationException("NUL cannot be opened as a std handle (PREPUSH_JOB_FAULT)");
        }
        var inherit = new SECURITY_ATTRIBUTES();
        inherit.nLength = (uint)Marshal.SizeOf(typeof(SECURITY_ATTRIBUTES));
        inherit.bInheritHandle = true;
        IntPtr opened = CreateFile("NUL", GENERIC_READ | GENERIC_WRITE, FILE_SHARE_READ | FILE_SHARE_WRITE, ref inherit, OPEN_EXISTING, 0, IntPtr.Zero);
        if (opened == new IntPtr(-1))
        {
            throw new InvalidOperationException("NUL cannot be opened as a std handle (Win32 error " + Marshal.GetLastWin32Error() + ")");
        }
        nulHandle = opened;
        return nulHandle;
    }

    static IntPtr RequireStdHandle(int which)
    {
        IntPtr handle = GetStdHandle(which);
        string fault = Environment.GetEnvironmentVariable("PREPUSH_JOB_FAULT");
        if (fault == "stdhandle" || fault == "nulhandle")
        {
            handle = IntPtr.Zero;
        }
        if (handle == IntPtr.Zero || handle == new IntPtr(-1))
        {
            return NulHandle();
        }
        return handle;
    }

    static IntPtr StartSuspendedInJob(IntPtr job, string[] argv)
    {
        var startup = new STARTUPINFO();
        startup.cb = (uint)Marshal.SizeOf(typeof(STARTUPINFO));
        startup.dwFlags = STARTF_USESTDHANDLES;
        startup.hStdInput = RequireStdHandle(-10);
        startup.hStdOutput = RequireStdHandle(-11);
        startup.hStdError = RequireStdHandle(-12);
        var commandLine = new StringBuilder(JoinArgv(argv));
        uint flags = CREATE_SUSPENDED | CREATE_NO_WINDOW;
        PROCESS_INFORMATION info;
        if (!CreateProcess(argv[0], commandLine, IntPtr.Zero, IntPtr.Zero, true, flags, IntPtr.Zero, null, ref startup, out info))
        {
            throw new InvalidOperationException("CreateProcess failed err=" + Marshal.GetLastWin32Error());
        }
        if (!AssignProcessToJobObject(job, info.hProcess))
        {
            int err = Marshal.GetLastWin32Error();
            Discard(info);
            throw new InvalidOperationException("AssignProcessToJobObject failed err=" + err);
        }
        if (ResumeThread(info.hThread) == RESUME_FAILED)
        {
            int err = Marshal.GetLastWin32Error();
            Discard(info);
            throw new InvalidOperationException("ResumeThread failed err=" + err);
        }
        CloseHandle(info.hThread);
        return info.hProcess;
    }

    static void Discard(PROCESS_INFORMATION info)
    {
        TerminateProcess(info.hProcess, 1);
        CloseHandle(info.hThread);
        CloseHandle(info.hProcess);
    }

    static int Watch(IntPtr job, IntPtr owner, IntPtr leg, string stopFile, int deadlineS, out string outcome)
    {
        var clock = Stopwatch.StartNew();
        int code = DeadlineExit;
        while (true)
        {
            if (IsSignaled(leg, 0))
            {
                code = LegExitCode(leg);
                outcome = OutcomeLeg;
                break;
            }
            if (IsSignaled(owner, 100))
            {
                code = OwnerGoneExit;
                outcome = OutcomeOwner;
                break;
            }
            if (File.Exists(stopFile))
            {
                code = StopFileExit;
                outcome = OutcomeStop;
                break;
            }
            if (clock.Elapsed.TotalSeconds >= deadlineS)
            {
                code = DeadlineExit;
                outcome = OutcomeDeadline;
                break;
            }
        }
        WritePidsIfRequested(job);
        if (Environment.GetEnvironmentVariable("PREPUSH_JOB_FAULT") == "supervise")
        {
            throw new InvalidOperationException("supervision refused (PREPUSH_JOB_FAULT)");
        }
        TerminateJobObject(job, (uint)code);
        return code;
    }

    static bool IsSignaled(IntPtr handle, uint millis)
    {
        uint result = WaitForSingleObject(handle, millis);
        if (result == WAIT_FAILED)
        {
            throw new InvalidOperationException("WaitForSingleObject failed err=" + Marshal.GetLastWin32Error());
        }
        return result == WAIT_OBJECT_0;
    }

    static int LegExitCode(IntPtr leg)
    {
        uint code;
        if (!GetExitCodeProcess(leg, out code))
        {
            throw new InvalidOperationException("GetExitCodeProcess failed err=" + Marshal.GetLastWin32Error());
        }
        return (int)code;
    }

    static void WritePidsIfRequested(IntPtr job)
    {
        string path = Environment.GetEnvironmentVariable("PREPUSH_JOB_PIDS_FILE");
        if (string.IsNullOrEmpty(path))
        {
            return;
        }
        var text = new StringBuilder();
        foreach (uint pid in JobPids(job))
        {
            text.Append(pid).Append("\r\n");
        }
        File.WriteAllText(path, text.ToString(), Encoding.ASCII);
    }

    static List<uint> JobPids(IntPtr job)
    {
        int size = 8 + IntPtr.Size * MaxPids;
        IntPtr buffer = Marshal.AllocHGlobal(size);
        var list = new List<uint>();
        try
        {
            uint returned;
            bool ok = QueryInformationJobObject(job, JobObjectBasicProcessIdList, buffer, (uint)size, out returned);
            if (!ok && Marshal.GetLastWin32Error() != ERROR_MORE_DATA)
            {
                throw new InvalidOperationException("QueryInformationJobObject failed err=" + Marshal.GetLastWin32Error());
            }
            int inList = Marshal.ReadInt32(buffer, 4);
            for (int i = 0; i < inList && i < MaxPids; i++)
            {
                list.Add((uint)Marshal.ReadIntPtr(buffer, 8 + i * IntPtr.Size).ToInt64());
            }
        }
        finally
        {
            Marshal.FreeHGlobal(buffer);
        }
        return list;
    }

    static string[] SplitArgv(byte[] bytes)
    {
        var parts = new List<string>(Encoding.UTF8.GetString(bytes).Split('\0'));
        if (parts.Count > 0 && parts[parts.Count - 1].Length == 0)
        {
            parts.RemoveAt(parts.Count - 1);
        }
        return parts.ToArray();
    }

    static string JoinArgv(string[] argv)
    {
        var quoted = new List<string>();
        foreach (string arg in argv)
        {
            quoted.Add(QuoteArg(arg));
        }
        return string.Join(" ", quoted);
    }

    static string QuoteArg(string arg)
    {
        if (arg.Length > 0 && arg.IndexOfAny(new char[] { ' ', '\t', '"' }) < 0)
        {
            return arg;
        }
        var sb = new StringBuilder("\"");
        int backslashes = 0;
        foreach (char c in arg)
        {
            if (c == '\\')
            {
                backslashes++;
                continue;
            }
            if (c == '"')
            {
                sb.Append('\\', backslashes * 2 + 1);
            }
            else
            {
                sb.Append('\\', backslashes);
            }
            sb.Append(c);
            backslashes = 0;
        }
        sb.Append('\\', backslashes * 2);
        sb.Append('"');
        return sb.ToString();
    }

    static int Fail(string resultFile, string outcome, int code, string message)
    {
        Console.Error.WriteLine("prepush-job: " + message.Replace("\r", " ").Replace("\n", " "));
        Record(resultFile, outcome);
        return code;
    }

    static void Record(string resultFile, string outcome)
    {
        File.WriteAllText(resultFile, outcome, Encoding.ASCII);
    }
}
'@

try {
    if ($env:PREPUSH_JOB_FAULT -eq 'addtype') {
        throw 'Add-Type refused (PREPUSH_JOB_FAULT)'
    }
    Add-Type -TypeDefinition $prepushJobSource -Language CSharp
} catch {
    $reason = ($_.Exception.Message -split "[\r\n]+")[0]
    [Console]::Error.WriteLine('prepush-job: Add-Type failed: ' + $reason)
    Write-Outcome 'refused'
    exit 70
}

exit ([PrepushJob]::RunFile($ownerValue, $StopFile, $deadlineValue, $CommandFile, $ResultFile))
