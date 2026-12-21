using System;
using System.ComponentModel;
using System.Linq;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

internal static class WorkspaceWriter {
    const uint Synchronize = 0x00100000, QueryLimitedInformation = 0x1000;
    const uint JobQuery = 4, KillOnClose = 0x2000, ExtendedStartup = 0x00080000;
    const uint WaitTimeout = 258, Infinite = 0xffffffff;

    [StructLayout(LayoutKind.Sequential)]
    struct BasicLimit {
        public long PerProcessTime, PerJobTime;
        public uint Flags;
        public UIntPtr MinimumWorkingSet, MaximumWorkingSet;
        public uint ActiveProcessLimit;
        public UIntPtr Affinity;
        public uint PriorityClass, SchedulingClass;
    }
    [StructLayout(LayoutKind.Sequential)]
    struct ExtendedLimit {
        public BasicLimit Basic;
        public ulong ReadOps, WriteOps, OtherOps, ReadBytes, WriteBytes, OtherBytes;
        public UIntPtr ProcessMemory, JobMemory, PeakProcessMemory, PeakJobMemory;
    }
    [StructLayout(LayoutKind.Sequential)]
    struct Accounting {
        public long User, Kernel, PeriodUser, PeriodKernel;
        public uint PageFaults, TotalProcesses, ActiveProcesses, TerminatedProcesses;
    }
    [StructLayout(LayoutKind.Sequential)]
    struct Startup {
        public uint Size;
        public IntPtr Reserved, Desktop, Title;
        public uint X, Y, XSize, YSize, XCount, YCount, Fill, Flags;
        public ushort Show, ReservedSize;
        public IntPtr ReservedBytes, Input, Output, Error;
        public IntPtr Attributes;
    }
    [StructLayout(LayoutKind.Sequential)]
    struct ProcessBasicInfo {
        public IntPtr ExitStatus, Peb, Affinity, Priority, Pid, ParentPid;
    }
    [StructLayout(LayoutKind.Sequential)]
    struct ProcessInfo {
        public IntPtr Process, Thread;
        public uint Pid, Tid;
    }

    [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
    static extern IntPtr CreateJobObject(IntPtr attributes, string name);
    [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
    static extern IntPtr OpenJobObject(uint access, bool inherit, string name);
    [DllImport("kernel32.dll", SetLastError=true)]
    static extern bool SetInformationJobObject(IntPtr job, int kind, ref ExtendedLimit limits, uint size);
    [DllImport("kernel32.dll", SetLastError=true)]
    static extern bool QueryInformationJobObject(IntPtr job, int kind, out Accounting result, uint size, IntPtr returned);
    [DllImport("kernel32.dll", SetLastError=true)]
    static extern bool TerminateJobObject(IntPtr job, uint code);
    [DllImport("kernel32.dll", SetLastError=true)]
    static extern IntPtr OpenProcess(uint access, bool inherit, uint pid);
    [DllImport("kernel32.dll", SetLastError=true)]
    static extern bool GetProcessTimes(IntPtr process, out long creation, out long exit, out long kernel, out long user);
    [DllImport("ntdll.dll")]
    static extern int NtQueryInformationProcess(IntPtr process, int kind, out ProcessBasicInfo information, uint size, IntPtr returned);
    [DllImport("kernel32.dll")]
    static extern IntPtr GetCurrentProcess();
    [DllImport("kernel32.dll", SetLastError=true)]
    static extern bool InitializeProcThreadAttributeList(IntPtr list, int count, int flags, ref IntPtr size);
    [DllImport("kernel32.dll", SetLastError=true)]
    static extern bool UpdateProcThreadAttribute(IntPtr list, uint flags, IntPtr key, IntPtr value, IntPtr size, IntPtr previous, IntPtr returned);
    [DllImport("kernel32.dll")]
    static extern void DeleteProcThreadAttributeList(IntPtr list);
    [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
    static extern bool CreateProcess(string executable, StringBuilder command, IntPtr processAttributes,
        IntPtr threadAttributes, bool inherit, uint flags, IntPtr environment, string cwd,
        ref Startup startup, out ProcessInfo process);
    [DllImport("kernel32.dll")]
    static extern IntPtr GetStdHandle(int stream);
    [DllImport("kernel32.dll", SetLastError=true)]
    static extern uint WaitForSingleObject(IntPtr handle, uint milliseconds);
    [DllImport("kernel32.dll", SetLastError=true)]
    static extern uint WaitForMultipleObjects(uint count, IntPtr[] handles, bool all, uint milliseconds);
    [DllImport("kernel32.dll", SetLastError=true)]
    static extern bool GetExitCodeProcess(IntPtr process, out uint code);
    [DllImport("kernel32.dll")]
    static extern bool CloseHandle(IntPtr handle);

    static void Require(bool ok) {
        if (!ok) throw new Win32Exception(Marshal.GetLastWin32Error());
    }

    // CreateProcess receives one command line. Quote each argument using the
    // Windows CRT rules, including backslashes before quotes and the end.
    static string Quote(string value) {
        var quoted = new StringBuilder("\"");
        int slashes = 0;
        foreach (char ch in value) {
            if (ch == '\\') { slashes++; continue; }
            if (ch == '"') quoted.Append('\\', slashes + 1);
            quoted.Append('\\', slashes).Append(ch);
            slashes = 0;
        }
        return quoted.Append('\\', slashes * 2).Append('"').ToString();
    }

    static string JobName(string value) {
        Guid id;
        if (!Guid.TryParseExact(value, "D", out id)) throw new ArgumentException("Invalid writer ID");
        return "Local\\PiScienceWriter-" + id.ToString("D");
    }

    static int Run(uint ownerPid, string name, string[] command) {
        IntPtr job = CreateJobObject(IntPtr.Zero, name);
        Require(job != IntPtr.Zero);
        int createError = Marshal.GetLastWin32Error();
        IntPtr owner = IntPtr.Zero, list = IntPtr.Zero, value = IntPtr.Zero;
        bool initialized = false;
        ProcessInfo process = new ProcessInfo();
        try {
            if (createError == 183) throw new InvalidOperationException("Writer Job Object already exists");
            // Create the named fence before checking the owner. Recovery can
            // only observe no job after owner death if this launcher can't run.
            ProcessBasicInfo basic;
            if (NtQueryInformationProcess(GetCurrentProcess(), 0, out basic,
                (uint)Marshal.SizeOf(typeof(ProcessBasicInfo)), IntPtr.Zero) != 0 ||
                basic.ParentPid.ToInt64() != ownerPid) return 125;
            owner = OpenProcess(Synchronize | QueryLimitedInformation, false, ownerPid);
            Require(owner != IntPtr.Zero);
            long ownerCreated, selfCreated, unused;
            Require(GetProcessTimes(owner, out ownerCreated, out unused, out unused, out unused));
            Require(GetProcessTimes(GetCurrentProcess(), out selfCreated, out unused, out unused, out unused));
            if (ownerCreated > selfCreated || WaitForSingleObject(owner, 0) != WaitTimeout) return 125;

            var limit = new ExtendedLimit();
            limit.Basic.Flags = KillOnClose;
            Require(SetInformationJobObject(job, 9, ref limit, (uint)Marshal.SizeOf(typeof(ExtendedLimit))));
            IntPtr size = IntPtr.Zero;
            InitializeProcThreadAttributeList(IntPtr.Zero, 1, 0, ref size);
            Require(size != IntPtr.Zero);
            list = Marshal.AllocHGlobal(size);
            Require(InitializeProcThreadAttributeList(list, 1, 0, ref size));
            initialized = true;
            value = Marshal.AllocHGlobal(IntPtr.Size);
            Marshal.WriteIntPtr(value, job);
            // PROC_THREAD_ATTRIBUTE_JOB_LIST assigns the process to the job
            // atomically at creation, before any workload instruction runs.
            Require(UpdateProcThreadAttribute(list, 0, new IntPtr(0x0002000D), value,
                new IntPtr(IntPtr.Size), IntPtr.Zero, IntPtr.Zero));
            var startup = new Startup {
                Size = (uint)Marshal.SizeOf(typeof(Startup)), Flags = 0x100,
                Input = GetStdHandle(-10), Output = GetStdHandle(-11), Error = GetStdHandle(-12),
                Attributes = list,
            };
            Require(CreateProcess(null, new StringBuilder(String.Join(" ", command.Select(Quote))),
                IntPtr.Zero, IntPtr.Zero, true, ExtendedStartup, IntPtr.Zero, null, ref startup, out process));
            uint waited = WaitForMultipleObjects(2, new[] { owner, process.Process }, false, Infinite);
            uint code = 125;
            if (waited == 1) Require(GetExitCodeProcess(process.Process, out code));
            else Require(waited == 0);
            Require(TerminateJobObject(job, code));
            // Keep the named fence until the kernel has stopped every member.
            for (;;) {
                Accounting status;
                Require(QueryInformationJobObject(job, 1, out status,
                    (uint)Marshal.SizeOf(typeof(Accounting)), IntPtr.Zero));
                if (status.ActiveProcesses == 0) break;
                Thread.Sleep(10);
            }
            return unchecked((int)code);
        } finally {
            if (process.Thread != IntPtr.Zero) CloseHandle(process.Thread);
            if (process.Process != IntPtr.Zero) CloseHandle(process.Process);
            if (owner != IntPtr.Zero) CloseHandle(owner);
            if (initialized) DeleteProcThreadAttributeList(list);
            if (list != IntPtr.Zero) Marshal.FreeHGlobal(list);
            if (value != IntPtr.Zero) Marshal.FreeHGlobal(value);
            CloseHandle(job);
        }
    }

    static int Main(string[] args) {
        try {
            if (args.Length == 2 && args[0] == "--identity") {
                IntPtr process = OpenProcess(QueryLimitedInformation, false, UInt32.Parse(args[1]));
                Require(process != IntPtr.Zero);
                try {
                    long created, unused;
                    Require(GetProcessTimes(process, out created, out unused, out unused, out unused));
                    // Match the UTC ticks stored by older PowerShell-based registrations.
                    Console.WriteLine(DateTime.FromFileTimeUtc(created).Ticks.ToString(
                        System.Globalization.CultureInfo.InvariantCulture));
                    return 0;
                } finally {
                    CloseHandle(process);
                }
            }
            if (args.Length == 2 && args[0] == "--probe") {
                IntPtr job = OpenJobObject(JobQuery, false, JobName(args[1]));
                if (job == IntPtr.Zero) return Marshal.GetLastWin32Error() == 2 ? 1 : 2;
                CloseHandle(job);
                return 0;
            }
            if (args.Length >= 4 && args[0] == "--run")
                return Run(UInt32.Parse(args[1]), JobName(args[2]), args.Skip(3).ToArray());

            string shell = Environment.GetEnvironmentVariable("PI_SCIENCE_WRITER_SHELL");
            string owner = Environment.GetEnvironmentVariable("PI_SCIENCE_WRITER_OWNER");
            string id = Environment.GetEnvironmentVariable("PI_SCIENCE_WRITER_ID");
            Environment.SetEnvironmentVariable("PI_SCIENCE_WRITER_SHELL", null);
            Environment.SetEnvironmentVariable("PI_SCIENCE_WRITER_OWNER", null);
            Environment.SetEnvironmentVariable("PI_SCIENCE_WRITER_ID", null);
            if (String.IsNullOrEmpty(shell)) throw new ArgumentException("Missing writer command");
            return Run(UInt32.Parse(owner), JobName(id), new[] { shell }.Concat(args).ToArray());
        } catch (Exception error) {
            Console.Error.WriteLine("Workspace writer: " + error.Message);
            return 125;
        }
    }
}
