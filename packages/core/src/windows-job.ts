/**
 * Windows job-object shepherd for cancellable process runs.
 *
 * The code in this module is only reached from the Windows branch of the signal path in
 * `exec.ts`. It is written so the decisions can be unit-tested on every OS: the embedded C#
 * source is inert text, the cache/verification code uses Node's file APIs, and every external
 * effect a test cannot perform on Linux (running `csc.exe`, the verified helper, Windows ACL
 * tools, warnings) is behind a `cancellationHooks` seam.
 *
 * See `docs/adr/0031-windows-job-object-shepherd.md` for why the helper exists, the protocol,
 * and the accepted same-user residual.
 */

import { type ChildProcess, execFile, type SpawnOptions } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { addAbortListener } from 'node:events'
import { existsSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { delimiter, join, resolve, win32 } from 'node:path'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

/**
 * The reserved exit code for a shepherd-internal failure.
 *
 * The value is chosen to be:
 *  - below `2^31`, so Node reports it unchanged as a positive 32-bit exit code on Windows
 *    (Windows exit codes above that are reported signed);
 *  - not a conventional small shell exit code, so a normal command collision is implausible;
 *  - still only one half of the protocol. Node treats this code as "the target never ran" only
 *    when stderr's first line is the marker carrying this run's nonce and stdout is empty.
 *    A target that genuinely exits with the same number is reported unchanged.
 */
export const WINDOWS_SHEPHERD_EXIT_CODE = 0x41a70e1f

/** Marker emitted only by the shepherd, before the target is resumed. */
export const WINDOWS_SHEPHERD_MARKER = 'ANVIL-SHEPHERD-UNAVAILABLE'

/** Compile budget for the one-time helper build. */
export const WINDOWS_SHEPHERD_COMPILE_TIMEOUT_MS = 30_000

/** How long a verification run of `--check-dir` may take. */
const WINDOWS_SHEPHERD_CHECK_DIR_TIMEOUT_MS = 10_000

/**
 * The embedded helper source.
 *
 * C# 5 only: this compiles with the in-box .NET Framework 4.0 `csc.exe` that ships on Windows.
 * No interpolated strings, `nameof`, expression-bodied members, null-conditional operators,
 * auto-property initialisers or `using static`.
 */
export const WINDOWS_SHEPHERD_SOURCE = String.raw`using System;
using System.IO;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Principal;
using System.Text;

internal static class Program
{
    // Shared with packages/core/src/windows-job.ts. Kept below 2^31 so Node reports it
    // unchanged as a positive exit code.
    private const int RESERVED_EXIT_CODE = unchecked((int)0x41A70E1F);

    private const uint CREATE_SUSPENDED = 0x00000004;
    private const uint CREATE_UNICODE_ENVIRONMENT = 0x00000400;
    private const uint CREATE_NO_WINDOW = 0x08000000;
    private const int STARTF_USESTDHANDLES = 0x00000100;
    private const int STARTF_USESHOWWINDOW = 0x00000001;
    private const short SW_HIDE = 0;
    private const int STD_INPUT_HANDLE = -10;
    private const int STD_OUTPUT_HANDLE = -11;
    private const int STD_ERROR_HANDLE = -12;
    private const uint INFINITE = 0xFFFFFFFF;
    private const int JobObjectAssociateCompletionPortInformation = 7;
    private const int JobObjectExtendedLimitInformation = 9;
    private const uint JOB_OBJECT_LIMIT_BREAKAWAY_OK = 0x00000800;
    private const uint JOB_OBJECT_LIMIT_SILENT_BREAKAWAY_OK = 0x00001000;
    private const uint JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x00002000;
    private const uint JOB_OBJECT_MSG_ACTIVE_PROCESS_ZERO = 4;

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct STARTUPINFO
    {
        public int cb;
        public string lpReserved;
        public string lpDesktop;
        public string lpTitle;
        public int dwX;
        public int dwY;
        public int dwXSize;
        public int dwYSize;
        public int dwXCountChars;
        public int dwYCountChars;
        public int dwFillAttribute;
        public int dwFlags;
        public short wShowWindow;
        public short cbReserved2;
        public IntPtr lpReserved2;
        public IntPtr hStdInput;
        public IntPtr hStdOutput;
        public IntPtr hStdError;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct PROCESS_INFORMATION
    {
        public IntPtr hProcess;
        public IntPtr hThread;
        public int dwProcessId;
        public int dwThreadId;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct JOBOBJECT_BASIC_LIMIT_INFORMATION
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
    private struct IO_COUNTERS
    {
        public ulong ReadOperationCount;
        public ulong WriteOperationCount;
        public ulong OtherOperationCount;
        public ulong ReadTransferCount;
        public ulong WriteTransferCount;
        public ulong OtherTransferCount;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct JOBOBJECT_EXTENDED_LIMIT_INFORMATION
    {
        public JOBOBJECT_BASIC_LIMIT_INFORMATION BasicLimitInformation;
        public IO_COUNTERS IoInfo;
        public UIntPtr ProcessMemoryLimit;
        public UIntPtr JobMemoryLimit;
        public UIntPtr PeakProcessMemoryUsed;
        public UIntPtr PeakJobMemoryUsed;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct JOBOBJECT_ASSOCIATE_COMPLETION_PORT
    {
        public IntPtr CompletionKey;
        public IntPtr CompletionPort;
    }

    // Returns IntPtr, not string: the buffer belongs to the process, and a string return
    // would make the marshaller free it with CoTaskMemFree and corrupt the heap.
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
    private static extern IntPtr GetCommandLineW();

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, ExactSpelling = true, SetLastError = true)]
    private static extern bool CreateProcessW(
        string lpApplicationName,
        StringBuilder lpCommandLine,
        IntPtr lpProcessAttributes,
        IntPtr lpThreadAttributes,
        bool bInheritHandles,
        uint dwCreationFlags,
        IntPtr lpEnvironment,
        string lpCurrentDirectory,
        ref STARTUPINFO lpStartupInfo,
        out PROCESS_INFORMATION lpProcessInformation);

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, ExactSpelling = true, SetLastError = true)]
    private static extern IntPtr CreateJobObjectW(IntPtr lpJobAttributes, string lpName);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool SetInformationJobObject(
        IntPtr hJob,
        int jobObjectInformationClass,
        ref JOBOBJECT_EXTENDED_LIMIT_INFORMATION lpJobObjectInformation,
        int cbJobObjectInformationLength);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool SetInformationJobObject(
        IntPtr hJob,
        int jobObjectInformationClass,
        ref JOBOBJECT_ASSOCIATE_COMPLETION_PORT lpJobObjectInformation,
        int cbJobObjectInformationLength);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool QueryInformationJobObject(
        IntPtr hJob,
        int jobObjectInformationClass,
        out JOBOBJECT_EXTENDED_LIMIT_INFORMATION lpJobObjectInformation,
        int cbJobObjectInformationLength,
        IntPtr lpReturnLength);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool AssignProcessToJobObject(IntPtr hJob, IntPtr hProcess);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern uint ResumeThread(IntPtr hThread);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool TerminateProcess(IntPtr hProcess, uint uExitCode);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool GetExitCodeProcess(IntPtr hProcess, out uint lpExitCode);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern uint WaitForSingleObject(IntPtr hHandle, uint dwMilliseconds);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool CloseHandle(IntPtr hObject);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern IntPtr CreateIoCompletionPort(
        IntPtr fileHandle,
        IntPtr existingCompletionPort,
        UIntPtr completionKey,
        uint numberOfConcurrentThreads);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool GetQueuedCompletionStatus(
        IntPtr completionPort,
        out uint lpNumberOfBytes,
        out UIntPtr lpCompletionKey,
        out IntPtr lpOverlapped,
        uint dwMilliseconds);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool IsProcessInJob(IntPtr processHandle, IntPtr jobHandle, out bool result);

    [DllImport("kernel32.dll")]
    private static extern IntPtr GetCurrentProcess();

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern IntPtr GetStdHandle(int nStdHandle);

    private static int Main(string[] args)
    {
        if (args.Length > 0 && args[0] == "--noop")
        {
            return 0;
        }
        if (args.Length > 0 && args[0] == "--probe")
        {
            Console.Out.WriteLine(Probe());
            return 0;
        }
        if (args.Length > 1 && args[0] == "--check-dir")
        {
            return CheckDir(args[1]);
        }
        return RunShepherd();
    }

    private static int Fail(string nonce, string reason, int error)
    {
        Console.Error.WriteLine("ANVIL-SHEPHERD-UNAVAILABLE " + nonce + " " + reason + " " + error.ToString());
        return RESERVED_EXIT_CODE;
    }

    private static bool ParseCommandLine(string raw, out string nonce, out string applicationPath, out string targetCommandLine)
    {
        nonce = "";
        applicationPath = "";
        targetCommandLine = "";
        int length = raw.Length;
        if (length == 0)
        {
            return false;
        }

        int i = 0;
        if (raw[0] == '"')
        {
            i = 1;
            while (i < length && raw[i] != '"')
            {
                i++;
            }
            if (i >= length)
            {
                return false;
            }
            i++;
        }
        else
        {
            while (i < length && raw[i] != ' ')
            {
                i++;
            }
        }

        while (i < length && raw[i] == ' ')
        {
            i++;
        }
        int start = i;
        while (i < length && raw[i] != ' ')
        {
            i++;
        }
        nonce = raw.Substring(start, i - start);
        if (nonce.Length == 0)
        {
            return false;
        }

        while (i < length && raw[i] == ' ')
        {
            i++;
        }
        if (i >= length || raw[i] != '"')
        {
            return false;
        }
        i++;
        start = i;
        while (i < length && raw[i] != '"')
        {
            i++;
        }
        if (i >= length)
        {
            return false;
        }
        applicationPath = raw.Substring(start, i - start);
        i++;

        if (i >= length || raw[i] != ' ')
        {
            return false;
        }
        i++;
        targetCommandLine = raw.Substring(i);
        return true;
    }

    private static int RunShepherd()
    {
        string nonce;
        string applicationPath;
        string targetCommandLine;
        if (!ParseCommandLine(Marshal.PtrToStringUni(GetCommandLineW()), out nonce, out applicationPath, out targetCommandLine))
        {
            return Fail("00000000000000000000000000000000", "parse-command-line", 87);
        }

        STARTUPINFO startup = new STARTUPINFO();
        startup.cb = Marshal.SizeOf(typeof(STARTUPINFO));
        startup.dwFlags = STARTF_USESTDHANDLES | STARTF_USESHOWWINDOW;
        startup.wShowWindow = SW_HIDE;
        startup.hStdInput = GetStdHandle(STD_INPUT_HANDLE);
        startup.hStdOutput = GetStdHandle(STD_OUTPUT_HANDLE);
        startup.hStdError = GetStdHandle(STD_ERROR_HANDLE);

        PROCESS_INFORMATION process = new PROCESS_INFORMATION();
        StringBuilder commandLine = new StringBuilder(targetCommandLine);
        bool created = CreateProcessW(
            applicationPath,
            commandLine,
            IntPtr.Zero,
            IntPtr.Zero,
            true,
            CREATE_SUSPENDED | CREATE_UNICODE_ENVIRONMENT | CREATE_NO_WINDOW,
            IntPtr.Zero,
            null,
            ref startup,
            out process);
        if (!created)
        {
            return Fail(nonce, "create-process", Marshal.GetLastWin32Error());
        }

        IntPtr job = CreateJobObjectW(IntPtr.Zero, null);
        if (job == IntPtr.Zero)
        {
            int error = Marshal.GetLastWin32Error();
            TerminateProcess(process.hProcess, 1);
            CloseHandle(process.hThread);
            CloseHandle(process.hProcess);
            return Fail(nonce, "job-create", error);
        }

        JOBOBJECT_EXTENDED_LIMIT_INFORMATION limits = new JOBOBJECT_EXTENDED_LIMIT_INFORMATION();
        limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        if (!SetInformationJobObject(job, JobObjectExtendedLimitInformation, ref limits, Marshal.SizeOf(typeof(JOBOBJECT_EXTENDED_LIMIT_INFORMATION))))
        {
            int error = Marshal.GetLastWin32Error();
            TerminateProcess(process.hProcess, 1);
            CloseHandle(process.hThread);
            CloseHandle(process.hProcess);
            CloseHandle(job);
            return Fail(nonce, "job-limit", error);
        }

        IntPtr port = CreateIoCompletionPort(new IntPtr(-1), IntPtr.Zero, UIntPtr.Zero, 1);
        if (port == IntPtr.Zero)
        {
            int error = Marshal.GetLastWin32Error();
            TerminateProcess(process.hProcess, 1);
            CloseHandle(process.hThread);
            CloseHandle(process.hProcess);
            CloseHandle(job);
            return Fail(nonce, "job-port", error);
        }

        JOBOBJECT_ASSOCIATE_COMPLETION_PORT association = new JOBOBJECT_ASSOCIATE_COMPLETION_PORT();
        association.CompletionKey = IntPtr.Zero;
        association.CompletionPort = port;
        if (!SetInformationJobObject(job, JobObjectAssociateCompletionPortInformation, ref association, Marshal.SizeOf(typeof(JOBOBJECT_ASSOCIATE_COMPLETION_PORT))))
        {
            int error = Marshal.GetLastWin32Error();
            TerminateProcess(process.hProcess, 1);
            CloseHandle(process.hThread);
            CloseHandle(process.hProcess);
            CloseHandle(job);
            CloseHandle(port);
            return Fail(nonce, "job-port", error);
        }

        if (!AssignProcessToJobObject(job, process.hProcess))
        {
            int error = Marshal.GetLastWin32Error();
            TerminateProcess(process.hProcess, 1);
            CloseHandle(process.hThread);
            CloseHandle(process.hProcess);
            CloseHandle(job);
            CloseHandle(port);
            return Fail(nonce, "job-assign", error);
        }

        // Everything above this point happens before ResumeThread. The marker is never
        // written after the target has been allowed to run.
        if (ResumeThread(process.hThread) == 0xFFFFFFFF)
        {
            int error = Marshal.GetLastWin32Error();
            TerminateProcess(process.hProcess, 1);
            CloseHandle(process.hThread);
            CloseHandle(process.hProcess);
            CloseHandle(job);
            CloseHandle(port);
            return Fail(nonce, "resume-thread", error);
        }

        CloseHandle(process.hThread);
        // The target owns inheritable copies of these handles now. Holding our own copies
        // would keep Node's pipe ends open after the target exits.
        if (startup.hStdInput != IntPtr.Zero && startup.hStdInput != new IntPtr(-1))
        {
            CloseHandle(startup.hStdInput);
        }
        if (startup.hStdOutput != IntPtr.Zero && startup.hStdOutput != new IntPtr(-1))
        {
            CloseHandle(startup.hStdOutput);
        }
        if (startup.hStdError != IntPtr.Zero && startup.hStdError != new IntPtr(-1))
        {
            CloseHandle(startup.hStdError);
        }

        WaitForSingleObject(process.hProcess, INFINITE);
        uint exitCode;
        if (!GetExitCodeProcess(process.hProcess, out exitCode))
        {
            exitCode = 1;
        }

        WaitForJobEmpty(port);
        CloseHandle(process.hProcess);
        CloseHandle(job);
        CloseHandle(port);
        return unchecked((int)exitCode);
    }

    private static void WaitForJobEmpty(IntPtr port)
    {
        while (true)
        {
            uint message;
            UIntPtr key;
            IntPtr overlapped;
            if (!GetQueuedCompletionStatus(port, out message, out key, out overlapped, INFINITE))
            {
                return;
            }
            if (message == JOB_OBJECT_MSG_ACTIVE_PROCESS_ZERO)
            {
                return;
            }
        }
    }

    private static string Probe()
    {
        bool inJob = false;
        IsProcessInJob(GetCurrentProcess(), IntPtr.Zero, out inJob);
        string flags = "null";
        bool breakawayOk = false;
        bool silentBreakawayOk = false;
        bool killOnJobClose = false;
        if (inJob)
        {
            JOBOBJECT_EXTENDED_LIMIT_INFORMATION current = new JOBOBJECT_EXTENDED_LIMIT_INFORMATION();
            if (QueryInformationJobObject(IntPtr.Zero, JobObjectExtendedLimitInformation, out current, Marshal.SizeOf(typeof(JOBOBJECT_EXTENDED_LIMIT_INFORMATION)), IntPtr.Zero))
            {
                uint value = current.BasicLimitInformation.LimitFlags;
                flags = "\"0x" + value.ToString("X8") + "\"";
                breakawayOk = (value & JOB_OBJECT_LIMIT_BREAKAWAY_OK) != 0;
                silentBreakawayOk = (value & JOB_OBJECT_LIMIT_SILENT_BREAKAWAY_OK) != 0;
                killOnJobClose = (value & JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE) != 0;
            }
        }

        bool nestedAssignOk = ProbeNestedAssign();
        StringBuilder json = new StringBuilder();
        json.Append("{\"inJob\":").Append(inJob ? "true" : "false");
        json.Append(",\"jobLimitFlags\":").Append(flags);
        json.Append(",\"breakawayOk\":").Append(breakawayOk ? "true" : "false");
        json.Append(",\"silentBreakawayOk\":").Append(silentBreakawayOk ? "true" : "false");
        json.Append(",\"killOnJobClose\":").Append(killOnJobClose ? "true" : "false");
        json.Append(",\"nestedAssignOk\":").Append(nestedAssignOk ? "true" : "false");
        json.Append(",\"osVersion\":\"").Append(JsonEscape(Environment.OSVersion.VersionString)).Append("\"}");
        return json.ToString();
    }

    private static bool ProbeNestedAssign()
    {
        string exe = Environment.GetCommandLineArgs()[0];
        STARTUPINFO startup = new STARTUPINFO();
        startup.cb = Marshal.SizeOf(typeof(STARTUPINFO));
        startup.dwFlags = STARTF_USESHOWWINDOW;
        startup.wShowWindow = SW_HIDE;
        PROCESS_INFORMATION process = new PROCESS_INFORMATION();
        StringBuilder commandLine = new StringBuilder("\"" + exe + "\" --noop");
        if (!CreateProcessW(
            exe,
            commandLine,
            IntPtr.Zero,
            IntPtr.Zero,
            false,
            CREATE_SUSPENDED | CREATE_UNICODE_ENVIRONMENT | CREATE_NO_WINDOW,
            IntPtr.Zero,
            null,
            ref startup,
            out process))
        {
            return false;
        }

        IntPtr job = CreateJobObjectW(IntPtr.Zero, null);
        bool ok = false;
        if (job != IntPtr.Zero)
        {
            JOBOBJECT_EXTENDED_LIMIT_INFORMATION limits = new JOBOBJECT_EXTENDED_LIMIT_INFORMATION();
            limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
            if (SetInformationJobObject(job, JobObjectExtendedLimitInformation, ref limits, Marshal.SizeOf(typeof(JOBOBJECT_EXTENDED_LIMIT_INFORMATION))))
            {
                ok = AssignProcessToJobObject(job, process.hProcess);
            }
            TerminateProcess(process.hProcess, 1);
            CloseHandle(job);
        }
        else
        {
            TerminateProcess(process.hProcess, 1);
        }
        CloseHandle(process.hThread);
        CloseHandle(process.hProcess);
        return ok;
    }

    private static string JsonEscape(string value)
    {
        if (value == null)
        {
            return "";
        }
        StringBuilder builder = new StringBuilder();
        foreach (char c in value)
        {
            if (c == '\\')
            {
                builder.Append("\\\\");
            }
            else if (c == '"')
            {
                builder.Append("\\\"");
            }
            else if (c == '\n')
            {
                builder.Append("\\n");
            }
            else if (c == '\r')
            {
                builder.Append("\\r");
            }
            else if (c == '\t')
            {
                builder.Append("\\t");
            }
            else if (c < 32 || c > 126)
            {
                builder.Append("\\u").Append(((int)c).ToString("x4"));
            }
            else
            {
                builder.Append(c);
            }
        }
        return builder.ToString();
    }

    private static int CheckDir(string directory)
    {
        try
        {
            if (!Directory.Exists(directory))
            {
                Console.Error.WriteLine("check-dir-missing");
                return RESERVED_EXIT_CODE;
            }

            SecurityIdentifier current = WindowsIdentity.GetCurrent().User;
            DirectorySecurity security = Directory.GetAccessControl(directory);
            IdentityReference ownerReference = security.GetOwner(typeof(SecurityIdentifier));
            SecurityIdentifier owner = ownerReference as SecurityIdentifier;
            SecurityIdentifier system = new SecurityIdentifier("S-1-5-18");
            SecurityIdentifier administrators = new SecurityIdentifier("S-1-5-32-544");
            // The helper directory must belong to this user. When the process is elevated,
            // Windows records the object owner as BUILTIN\Administrators even though the
            // token's user SID is unchanged; that is the same human, and the Administrators
            // SID is already trusted for ACEs below. Any other owner is refused.
            if (owner == null || current == null || (!owner.Equals(current) && !owner.Equals(administrators)))
            {
                Console.Error.WriteLine("check-dir-owner");
                return RESERVED_EXIT_CODE;
            }

            SecurityIdentifier creatorOwner = new SecurityIdentifier("S-1-3-0");
            SecurityIdentifier ownerRights = new SecurityIdentifier("S-1-3-4");
            FileSystemRights risky =
                FileSystemRights.WriteData |
                FileSystemRights.AppendData |
                FileSystemRights.Delete |
                FileSystemRights.ChangePermissions |
                FileSystemRights.TakeOwnership |
                FileSystemRights.DeleteSubdirectoriesAndFiles |
                FileSystemRights.WriteAttributes |
                FileSystemRights.WriteExtendedAttributes |
                // GENERIC_ALL and GENERIC_WRITE in a raw, unmapped ACE mask.
                (FileSystemRights)0x50000000;

            AuthorizationRuleCollection rules = security.GetAccessRules(true, true, typeof(SecurityIdentifier));
            foreach (FileSystemAccessRule rule in rules)
            {
                if (rule.AccessControlType != AccessControlType.Allow)
                {
                    continue;
                }
                SecurityIdentifier sid = rule.IdentityReference as SecurityIdentifier;
                if (sid == null)
                {
                    continue;
                }
                if (sid.Equals(current) || sid.Equals(system) || sid.Equals(administrators))
                {
                    continue;
                }
                // CREATOR OWNER and OWNER RIGHTS inherit-only ACEs resolve to the owner.
                if (sid.Equals(creatorOwner) || sid.Equals(ownerRights))
                {
                    continue;
                }
                if ((rule.FileSystemRights & risky) != 0)
                {
                    Console.Error.WriteLine("check-dir-ace");
                    return RESERVED_EXIT_CODE;
                }
            }
            return 0;
        }
        catch (Exception)
        {
            Console.Error.WriteLine("check-dir-error");
            return RESERVED_EXIT_CODE;
        }
    }
}`

/** SHA-256 of the embedded source, used as the cache key and integrity root. */
export const WINDOWS_SHEPHERD_SOURCE_SHA256 = createHash('sha256').update(WINDOWS_SHEPHERD_SOURCE, 'utf8').digest('hex')

export interface WindowsShepherdResult {
  ok: boolean
  exePath?: string
  reason?: string
}

export interface WindowsTreeKillMode {
  mode: 'taskkill' | 'shepherd'
  reason: string | null
}

export interface WindowsRunPlan {
  mode: 'taskkill' | 'shepherd'
  reason?: string
  exePath?: string
  nonce?: string
  applicationPath?: string
  targetCommandLine?: string
}

export interface WindowsShepherdTarget {
  file: string
  args: readonly string[]
  isShim: boolean
  resolvedPath: string
}

interface CompileRequest {
  cscPath: string
  sourcePath: string
  exePath: string
  timeoutMs: number
}

/**
 * Test seams for the cancellation failure branches and the Windows helper.
 *
 * `undefined` means the real implementation. The pre-existing fields are kept at the same
 * names so the existing cancellation tests keep working.
 */
export const cancellationHooks: {
  spawn?: (file: string, args: readonly string[], options: SpawnOptions) => ChildProcess
  spawnTaskkill?: (file: string, args: string[], options: SpawnOptions) => ChildProcess
  taskkillDeadlineMs?: number
  /** Deadline for stopping the shepherd itself on abort, before the taskkill last resort. */
  shepherdDeadlineMs?: number
  killProcessGroup?: (pid: number, signal: NodeJS.Signals) => boolean
  /** Test seam: when the leader is already gone, is `pid` currently a live process? */
  pidIsLive?: (pid: number) => boolean
  /** Test seam: wait after `stopping` is set, before the tree is signalled, so more output can arrive. */
  beforeKill?: () => Promise<void>
  /** Test seam: override the platform used for the Windows spawn-time decision. */
  platform?: NodeJS.Platform
  /** Test seam: warning sink. Defaults to `process.emitWarning`. */
  warn?: (message: string, options: { code: string }) => void
  /** Test seam: helper preparation (compile, verify, directory privacy). */
  prepareWindowsShepherd?: (env: NodeJS.ProcessEnv) => Promise<WindowsShepherdResult>
  /** Test seam: run the C# compiler. Defaults to the in-box csc.exe invocation. */
  compileWindowsShepherd?: (request: CompileRequest) => Promise<void>
  /** Test seam: locate csc.exe. Defaults to the SystemRoot Framework paths. */
  windowsCscPath?: (env: NodeJS.ProcessEnv) => string | null
  /** Test seam: the verified helper's own `--check-dir` run. */
  checkWindowsHelperDir?: (exePath: string, dir: string) => Promise<boolean>
  /** Test seam: apply the owner-only ACL to the helper directory. */
  applyWindowsHelperDirAcl?: (dir: string) => Promise<void>
  /** Test seam: environment used for the helper directory and compiler resolution. */
  windowsEnv?: NodeJS.ProcessEnv
} = {}

let lastMode: WindowsTreeKillMode = { mode: 'taskkill', reason: 'undecided' }
const warned = new Set<string>()
const checkedHelperDirs = new Set<string>()
const helperInCheckoutForUse = new Map<string, boolean>()
const compilesInFlight = new Map<string, Promise<void>>()

/**
 * The last Windows spawn-time decision. Read-only diagnostics for tests and support.
 */
export function windowsTreeKillMode(): WindowsTreeKillMode {
  return { ...lastMode }
}

function setLastMode(mode: 'taskkill' | 'shepherd', reason: string | null): void {
  lastMode = { mode, reason }
}

/**
 * Reset per-process memoisation and warning state. Only tests call this; production state is
 * intentionally process-lifetime.
 */
export function resetWindowsJobStateForTests(): void {
  warned.clear()
  checkedHelperDirs.clear()
  helperInCheckoutForUse.clear()
  compilesInFlight.clear()
  lastMode = { mode: 'taskkill', reason: 'undecided' }
}

function abortError(): Error {
  return Object.assign(new Error('The operation was aborted'), { name: 'AbortError', code: 'ABORT_ERR' })
}

/**
 * The SystemRoot value used by both taskkill and csc resolution.
 *
 * `C:\Windows` is the fallback when no drive-absolute root is named, matching the existing
 * `systemTaskkillPath` behaviour exactly.
 */
export function systemRootPath(env: NodeJS.ProcessEnv = process.env): string {
  const named = env.SystemRoot ?? env.SYSTEMROOT ?? env.windir ?? env.WINDIR ?? ''
  const root = /^[A-Za-z]:[\\/]/.test(named) ? named : 'C:\\Windows'
  return root.replace(/[\\/]+$/, '')
}

/** The two in-box csc.exe locations, in preference order. */
export function windowsCscCandidates(env: NodeJS.ProcessEnv = process.env): string[] {
  const root = systemRootPath(env)
  return [
    `${root}\\Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe`,
    `${root}\\Microsoft.NET\\Framework\\v4.0.30319\\csc.exe`,
  ]
}

function defaultCscPath(env: NodeJS.ProcessEnv): string | null {
  for (const candidate of windowsCscCandidates(env)) {
    try {
      if (statSync(candidate).isFile()) return candidate
    } catch {
      // Try the next framework directory.
    }
  }
  return null
}

/** The helper directory, or a named fallback reason. */
export function windowsHelperDir(
  env: NodeJS.ProcessEnv = process.env,
): { ok: true; dir: string } | { ok: false; reason: string } {
  const override = env.ANVIL_CONFIG_HOME
  if (override !== undefined && override !== '') {
    return { ok: true, dir: resolve(override, 'helpers') }
  }
  const localAppData = env.LOCALAPPDATA ?? ''
  if (!/^[A-Za-z]:[\\/]/.test(localAppData)) return { ok: false, reason: 'localappdata-invalid' }
  return { ok: true, dir: `${localAppData.replace(/[\\/]+$/, '')}\\anvil\\helpers` }
}

/** The cache file names derive from the embedded source hash. */
export function windowsShepherdNames(sourceSha256 = WINDOWS_SHEPHERD_SOURCE_SHA256): {
  base: string
  exe: string
  sidecar: string
} {
  const base = `anvil-shepherd-${sourceSha256.slice(0, 32)}`
  return { base, exe: `${base}.exe`, sidecar: `${base}.json` }
}

function parentPath(path: string): string {
  const trimmed = path.replace(/[\\/]+$/, '')
  if (trimmed === '' || /^[A-Za-z]:$/.test(trimmed) || /^[A-Za-z]:[\\/]$/.test(trimmed)) return ''
  if (trimmed === '/') return ''
  const slash = Math.max(trimmed.lastIndexOf('/'), trimmed.lastIndexOf('\\'))
  if (slash < 0) return ''
  if (slash === 2 && /^[A-Za-z]:/.test(trimmed)) return trimmed.slice(0, 3)
  return trimmed.slice(0, slash) || '/'
}

/** True when the directory or any ancestor contains a `.git` entry (file or directory). */
export function isInsideGitCheckout(directory: string): boolean {
  let current = directory
  for (;;) {
    try {
      lstatSync(join(current, '.git'))
      return true
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code
      if (code !== 'ENOENT' && code !== 'ENOTDIR') {
        // An ancestor we cannot inspect is not proven free of a checkout.
        return true
      }
    }
    const parent = parentPath(current)
    if (parent === '' || parent === current) return false
    current = parent
  }
}

function warnOnce(key: string, message: string): void {
  if (warned.has(key)) return
  warned.add(key)
  const sink = cancellationHooks.warn
  if (sink !== undefined) {
    sink(message, { code: 'ANVIL_WINDOWS_TREE_KILL' })
    return
  }
  process.emitWarning(message, { code: 'ANVIL_WINDOWS_TREE_KILL' })
}

/** Warn once per reason that the run fell back to the weaker taskkill guarantee. */
export function warnWindowsTreeKillFallback(reason: string): void {
  warnOnce(
    `fallback:${reason}`,
    `Windows cancellation is using taskkill /T because the job-object shepherd is unavailable (${reason}). taskkill /T cannot reach descendants after the leader exits.`,
  )
}

function warnUnknownKillSwitch(value: string): void {
  warnOnce(
    `kill-switch:${value}`,
    `ANVIL_WINDOWS_TREE_KILL=${JSON.stringify(value)} is not a recognised value; expected "taskkill". Using the default Windows cancellation path.`,
  )
}

/**
 * libuv's `quote_cmd_arg`, ported character for character.
 *
 * libuv quotes the argv it hands to CreateProcess; the shepherd has to build that same
 * command line itself, and the non-shim path must stay identical to Node's own spawn.
 */
export function windowsQuoteArg(arg: string): string {
  if (arg === '') return '""'
  if (!/[ \t"]/.test(arg)) return arg
  if (!/["\\]/.test(arg)) return `"${arg}"`

  let reversed = ''
  let quoteHit = true
  for (let i = arg.length - 1; i >= 0; i--) {
    const char = arg[i] as string
    reversed += char
    if (quoteHit && char === '\\') {
      reversed += '\\'
    } else if (char === '"') {
      quoteHit = true
      reversed += '\\'
    } else {
      quoteHit = false
    }
  }
  return `"${reversed.split('').reverse().join('')}"`
}

/** libuv's `make_program_args` with argv0 = file. */
export function windowsCommandLine(file: string, args: readonly string[]): string {
  return [windowsQuoteArg(file), ...args.map(windowsQuoteArg)].join(' ')
}

/**
 * The target command line exactly as libuv would have built it.
 *
 * A shim runs with `windowsVerbatimArguments: true`, so libuv joins unquoted argv0 and the
 * arguments with single spaces. Everything else uses `quote_cmd_arg`.
 */
export function windowsTargetCommandLine(target: WindowsShepherdTarget): string {
  if (target.isShim) return [target.file, ...target.args].join(' ')
  return windowsCommandLine(target.file, target.args)
}

/** The marker line the shepherd writes before the target is resumed. */
export function windowsShepherdMarker(nonce: string, reason: string, error: number | string): string {
  return `${WINDOWS_SHEPHERD_MARKER} ${nonce} ${reason} ${error}`
}

/**
 * Parse the shepherd's stderr and report an unavailable helper only for the unambiguous case:
 * reserved exit code, empty stdout, and the first stderr line carrying this run's nonce.
 */
export function parseWindowsShepherdUnavailable(
  result: { stdout: string; stderr: string; exitCode: number },
  nonce: string,
): { reason: string; error: string } | null {
  if (result.exitCode !== WINDOWS_SHEPHERD_EXIT_CODE || result.stdout !== '') return null
  const first = (result.stderr.split('\n')[0] ?? '').replace(/\r$/, '')
  const match = first.match(new RegExp(`^${WINDOWS_SHEPHERD_MARKER} ${nonce} ([a-z0-9-]+) (\\d+)$`))
  if (match === null) return null
  return { reason: match[1] as string, error: match[2] as string }
}

/** Reference implementation of the shepherd's command-line parser, for round-trip tests. */
export function parseWindowsShepherdCommandLine(
  raw: string,
): { nonce: string; applicationPath: string; targetCommandLine: string } | null {
  let i = 0
  const length = raw.length
  if (length === 0) return null
  if (raw[0] === '"') {
    i = 1
    while (i < length && raw[i] !== '"') i++
    if (i >= length) return null
    i++
  } else {
    while (i < length && raw[i] !== ' ') i++
  }
  while (i < length && raw[i] === ' ') i++
  const nonceStart = i
  while (i < length && raw[i] !== ' ') i++
  const nonce = raw.slice(nonceStart, i)
  if (nonce === '') return null
  while (i < length && raw[i] === ' ') i++
  if (i >= length || raw[i] !== '"') return null
  i++
  const applicationStart = i
  while (i < length && raw[i] !== '"') i++
  if (i >= length) return null
  const applicationPath = raw.slice(applicationStart, i)
  i++
  if (i >= length || raw[i] !== ' ') return null
  i++
  return { nonce, applicationPath, targetCommandLine: raw.slice(i) }
}

/** Build the raw command line Node passes to the shepherd. */
export function windowsShepherdCommandLine(
  exePath: string,
  nonce: string,
  applicationPath: string,
  targetCommandLine: string,
): string {
  return `"${exePath}" ${nonce} "${applicationPath}" ${targetCommandLine}`
}

export interface ShepherdVerification {
  ok: boolean
  reason?: 'missing' | 'unreadable' | 'sidecar' | 'schema' | 'source' | 'exe-sha'
}

function sha256File(path: string): string {
  return createHash('sha256').update(readFileSync(path)).digest('hex')
}

/** Verify the cached executable against its sidecar and the embedded source hash. */
export function verifyWindowsShepherd(
  exePath: string,
  sidecarPath: string,
  sourceSha256 = WINDOWS_SHEPHERD_SOURCE_SHA256,
): ShepherdVerification {
  if (!existsSync(exePath) || !existsSync(sidecarPath)) return { ok: false, reason: 'missing' }
  let sidecar: unknown
  try {
    sidecar = JSON.parse(readFileSync(sidecarPath, 'utf8'))
  } catch {
    return { ok: false, reason: 'sidecar' }
  }
  if (typeof sidecar !== 'object' || sidecar === null) return { ok: false, reason: 'sidecar' }
  const record = sidecar as { schema?: unknown; sourceSha256?: unknown; exeSha256?: unknown }
  if (record.schema !== 1) return { ok: false, reason: 'schema' }
  if (record.sourceSha256 !== sourceSha256) return { ok: false, reason: 'source' }
  if (typeof record.exeSha256 !== 'string' || !/^[0-9a-f]{64}$/.test(record.exeSha256)) {
    return { ok: false, reason: 'sidecar' }
  }
  let actual: string
  try {
    actual = sha256File(exePath)
  } catch {
    return { ok: false, reason: 'unreadable' }
  }
  if (actual !== record.exeSha256) return { ok: false, reason: 'exe-sha' }
  return { ok: true }
}

async function defaultCompile(request: CompileRequest): Promise<void> {
  await execFileAsync(
    request.cscPath,
    ['/nologo', '/target:exe', '/optimize+', `/out:${request.exePath}`, request.sourcePath],
    {
      windowsHide: true,
      shell: false,
      timeout: request.timeoutMs,
    },
  )
}

function compileFailedReason(err: unknown): string {
  const e = err as { killed?: boolean; code?: string | number; signal?: string; name?: string }
  if (
    e !== null &&
    typeof e === 'object' &&
    (e.killed === true ||
      e.code === 'ETIMEDOUT' ||
      e.signal === 'SIGTERM' ||
      e.signal === 'SIGKILL' ||
      e.name === 'TimeoutError')
  ) {
    return 'compile-timeout'
  }
  return 'compile-failed'
}

function installFile(temp: string, destination: string): boolean {
  try {
    renameSync(temp, destination)
    return true
  } catch {
    return false
  }
}

function defaultApplyAcl(dir: string): Promise<void> {
  if (process.platform !== 'win32') return Promise.resolve()
  return (async () => {
    const root = systemRootPath(process.env)
    const whoami = `${root}\\System32\\whoami.exe`
    const icacls = `${root}\\System32\\icacls.exe`
    const { stdout } = await execFileAsync(whoami, ['/user', '/fo', 'csv', '/nh'], {
      windowsHide: true,
      shell: false,
      timeout: WINDOWS_SHEPHERD_CHECK_DIR_TIMEOUT_MS,
    })
    const fields = String(stdout)
      .trim()
      .split(',')
      .map((field) => field.replace(/^"|"$/g, ''))
    const sid = fields[1]
    if (sid === undefined || !/^S-\d-(?:\d+-)+\d+$/.test(sid)) throw new Error('whoami did not name a SID')
    await execFileAsync(icacls, [dir, '/inheritance:r', '/grant:r', `*${sid}:(OI)(CI)F`, '*S-1-5-18:(OI)(CI)F'], {
      windowsHide: true,
      shell: false,
      timeout: WINDOWS_SHEPHERD_CHECK_DIR_TIMEOUT_MS,
    })
  })()
}

function defaultCheckHelperDir(exePath: string, dir: string): Promise<boolean> {
  if (process.platform !== 'win32') return Promise.resolve(true)
  return execFileAsync(exePath, ['--check-dir', dir], {
    windowsHide: true,
    shell: false,
    timeout: WINDOWS_SHEPHERD_CHECK_DIR_TIMEOUT_MS,
  }).then(
    () => true,
    () => false,
  )
}

async function applyHelperAcl(dir: string): Promise<void> {
  const apply = cancellationHooks.applyWindowsHelperDirAcl ?? defaultApplyAcl
  await apply(dir)
}

async function checkHelperDir(exePath: string, dir: string): Promise<boolean> {
  const check = cancellationHooks.checkWindowsHelperDir ?? defaultCheckHelperDir
  return check(exePath, dir)
}

async function compileShepherd(
  env: NodeJS.ProcessEnv,
  dir: string,
  exePath: string,
  sidecarPath: string,
): Promise<WindowsShepherdResult> {
  const existing = compilesInFlight.get(exePath)
  if (existing !== undefined) {
    try {
      await existing
      return { ok: true, exePath }
    } catch (err) {
      return { ok: false, reason: (err as { reason?: string }).reason ?? 'compile-failed' }
    }
  }

  const run = async (): Promise<void> => {
    // The in-checkout check is deliberately repeated for every compile, not just once per
    // process: ANVIL_CONFIG_HOME can be moved between runs.
    if (isInsideGitCheckout(dir))
      throw Object.assign(new Error('helper dir is in a checkout'), {
        reason: 'helper-dir-in-checkout',
      })

    const csc = (cancellationHooks.windowsCscPath ?? defaultCscPath)(env)
    if (csc === null) throw Object.assign(new Error('csc.exe not found'), { reason: 'csc-missing' })

    const suffix = `${process.pid}-${Date.now()}-${randomBytes(8).toString('hex')}`
    const sourcePath = join(dir, `.anvil-shepherd-src-${suffix}.cs`)
    const tempExe = join(dir, `.anvil-shepherd-exe-${suffix}.exe`)
    const tempSidecar = join(dir, `.anvil-shepherd-sidecar-${suffix}.json`)
    const finalExe = exePath
    const finalSidecar = sidecarPath

    try {
      writeFileSync(sourcePath, WINDOWS_SHEPHERD_SOURCE, 'utf8')
      const compile = cancellationHooks.compileWindowsShepherd ?? defaultCompile
      try {
        await compile({
          cscPath: csc,
          sourcePath,
          exePath: tempExe,
          timeoutMs: WINDOWS_SHEPHERD_COMPILE_TIMEOUT_MS,
        })
      } catch (err) {
        throw Object.assign(new Error('helper compile failed'), { reason: compileFailedReason(err) })
      }

      // Install the executable first. Another process may have won the race, in which case
      // its complete pair is just as good as ours: verify it instead of replacing it.
      let installed = installFile(tempExe, finalExe)
      if (!installed) {
        const accepted = verifyWindowsShepherd(finalExe, finalSidecar)
        if (accepted.ok) {
          installed = true
        } else {
          // The existing executable is not usable. Remove it only now, and treat a failed
          // removal (for example a file another process has open) as this compile failing.
          try {
            rmSync(finalExe, { force: true })
            installed = installFile(tempExe, finalExe)
          } catch {
            installed = false
          }
        }
      }
      if (!installed)
        throw Object.assign(new Error('helper executable could not be installed'), {
          reason: 'helper-verify-failed',
        })

      const installedSha = sha256File(finalExe)
      writeFileSync(
        tempSidecar,
        `${JSON.stringify({ schema: 1, sourceSha256: WINDOWS_SHEPHERD_SOURCE_SHA256, exeSha256: installedSha })}\n`,
        'utf8',
      )
      let sidecarInstalled = installFile(tempSidecar, finalSidecar)
      if (!sidecarInstalled) {
        const accepted = verifyWindowsShepherd(finalExe, finalSidecar)
        if (accepted.ok) {
          sidecarInstalled = true
        } else {
          try {
            rmSync(finalSidecar, { force: true })
            sidecarInstalled = installFile(tempSidecar, finalSidecar)
          } catch {
            sidecarInstalled = false
          }
        }
      }
      if (!sidecarInstalled) {
        throw Object.assign(new Error('helper sidecar could not be installed'), {
          reason: 'helper-verify-failed',
        })
      }
    } finally {
      rmSync(sourcePath, { force: true })
      rmSync(tempExe, { force: true })
      rmSync(tempSidecar, { force: true })
    }
  }

  const promise = run()
  compilesInFlight.set(exePath, promise)
  try {
    await promise
    return { ok: true, exePath }
  } catch (err) {
    return { ok: false, reason: (err as { reason?: string }).reason ?? 'compile-failed' }
  } finally {
    if (compilesInFlight.get(exePath) === promise) compilesInFlight.delete(exePath)
  }
}

/**
 * Ensure a verified helper exists and its directory is safe to use.
 *
 * Verification happens immediately before returning; the caller only has to await the
 * `spawn` that follows. The TOCTOU window between verification and CreateProcess is closed
 * against other users by the owner-only ACL and the directory check. A same-user writer is the
 * accepted residual named in ADR-0031.
 */
export async function ensureWindowsShepherd(env: NodeJS.ProcessEnv = process.env): Promise<WindowsShepherdResult> {
  const prepared = cancellationHooks.prepareWindowsShepherd
  if (prepared !== undefined) return prepared(env)

  const location = windowsHelperDir(env)
  if (!location.ok) return { ok: false, reason: location.reason }
  const dir = location.dir

  // Refuse before creating anything: an ANVIL_CONFIG_HOME inside a repository must not
  // acquire an `helpers` directory there, even transiently.
  let inside = helperInCheckoutForUse.get(dir)
  if (inside === undefined) {
    inside = isInsideGitCheckout(dir)
    helperInCheckoutForUse.set(dir, inside)
  }
  if (inside) return { ok: false, reason: 'helper-dir-in-checkout' }

  try {
    mkdirSync(dir, { recursive: true })
  } catch {
    return { ok: false, reason: 'helper-dir-create-failed' }
  }

  // The owner-only ACL is applied once per directory per process, whether we created it now
  // or it survived from an earlier run. The helper refuses to report the directory private
  // until this DACL is in place.
  if (!checkedHelperDirs.has(dir)) {
    try {
      await applyHelperAcl(dir)
    } catch {
      return { ok: false, reason: 'helper-dir-not-private' }
    }
  }

  const names = windowsShepherdNames()
  const exePath = join(dir, names.exe)
  const sidecarPath = join(dir, names.sidecar)

  let verification = verifyWindowsShepherd(exePath, sidecarPath)
  if (!verification.ok) {
    const compiled = await compileShepherd(env, dir, exePath, sidecarPath)
    if (!compiled.ok) return compiled
    verification = verifyWindowsShepherd(exePath, sidecarPath)
    if (!verification.ok) return { ok: false, reason: 'helper-verify-failed' }
  }

  if (!checkedHelperDirs.has(dir)) {
    const privateDir = await checkHelperDir(exePath, dir)
    if (!privateDir) return { ok: false, reason: 'helper-dir-not-private' }
    checkedHelperDirs.add(dir)
  }

  return { ok: true, exePath }
}

/**
 * Resolve a bare application name the way the shim path resolves a command.
 *
 * This mirrors `resolveCommand`'s Windows branch without importing `exec.ts`, which imports
 * this module. It is only used when `ComSpec` is missing or relative, so the ordinary Windows
 * path never reaches it.
 */
function findWindowsApplicationOnPath(candidate: string, env: NodeJS.ProcessEnv): string | null {
  const pathValue = env.PATH ?? env.Path ?? ''
  const extensions =
    env.PATHEXT === undefined || env.PATHEXT === ''
      ? ['.exe', '.com', '.cmd', '.bat']
      : env.PATHEXT.split(';').filter((extension) => extension !== '')
  const hasExtension = /\.[A-Za-z0-9]+$/.test(candidate)
  for (const directory of pathValue.split(delimiter).filter((entry) => entry !== '')) {
    const names = hasExtension ? [candidate] : extensions.map((extension) => `${candidate}${extension}`)
    for (const name of names) {
      const path = join(directory, name)
      try {
        if (statSync(path).isFile()) return path
      } catch {
        // Try the next extension or directory.
      }
    }
  }
  return null
}

function resolveApplicationPath(
  target: WindowsShepherdTarget,
  env: NodeJS.ProcessEnv,
  cwd: string | undefined,
): { ok: true; path: string } | { ok: false; reason: string } {
  const candidate = target.isShim ? target.file : target.resolvedPath
  if (candidate.includes('"')) return { ok: false, reason: 'app-path-contains-quote' }
  if (win32.isAbsolute(candidate)) return { ok: true, path: candidate }
  if (candidate.includes('/') || candidate.includes('\\')) {
    const resolved = win32.resolve(cwd ?? process.cwd(), candidate)
    return win32.isAbsolute(resolved) ? { ok: true, path: resolved } : { ok: false, reason: 'app-path-not-absolute' }
  }
  const found = findWindowsApplicationOnPath(candidate, env)
  if (found !== null && win32.isAbsolute(found)) return { ok: true, path: found }
  return { ok: false, reason: 'app-path-not-absolute' }
}

function abortable<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(abortError())
  return new Promise<T>((resolvePromise, rejectPromise) => {
    let done = false
    const listener = addAbortListener(signal, () => {
      if (done) return
      done = true
      rejectPromise(abortError())
    })
    promise.then(
      (value) => {
        if (done) return
        done = true
        listener[Symbol.dispose]()
        resolvePromise(value)
      },
      (err: unknown) => {
        if (done) return
        done = true
        listener[Symbol.dispose]()
        rejectPromise(err)
      },
    )
  })
}

/**
 * Choose shepherd or taskkill at spawn time, never at abort time.
 *
 * `ANVIL_WINDOWS_TREE_KILL=taskkill` deliberately selects the fallback with no warning; any
 * other non-empty value is ignored (default behaviour) and warned about once.
 */
export async function decideWindowsTreeKill(
  target: WindowsShepherdTarget,
  targetEnv: NodeJS.ProcessEnv,
  cwd: string | undefined,
  signal: AbortSignal,
): Promise<WindowsRunPlan> {
  const helperEnv = cancellationHooks.windowsEnv ?? process.env
  const killSwitch = helperEnv.ANVIL_WINDOWS_TREE_KILL
  if (killSwitch === 'taskkill') {
    setLastMode('taskkill', 'kill-switch')
    return { mode: 'taskkill', reason: 'kill-switch' }
  }
  if (killSwitch !== undefined && killSwitch !== '') warnUnknownKillSwitch(killSwitch)

  const application = resolveApplicationPath(target, targetEnv, cwd)
  if (!application.ok) {
    warnWindowsTreeKillFallback(application.reason)
    setLastMode('taskkill', application.reason)
    return { mode: 'taskkill', reason: application.reason }
  }

  let prepared: WindowsShepherdResult
  try {
    prepared = await abortable(ensureWindowsShepherd(helperEnv), signal)
  } catch (err) {
    if (err instanceof Error && err.name === 'AbortError') throw err
    prepared = { ok: false, reason: 'helper-verify-failed' }
  }
  if (!prepared.ok || prepared.exePath === undefined) {
    const reason = prepared.reason ?? 'helper-verify-failed'
    warnWindowsTreeKillFallback(reason)
    setLastMode('taskkill', reason)
    return { mode: 'taskkill', reason }
  }

  const plan: WindowsRunPlan = {
    mode: 'shepherd',
    exePath: prepared.exePath,
    nonce: randomBytes(16).toString('hex'),
    applicationPath: application.path,
    targetCommandLine: windowsTargetCommandLine(target),
  }
  setLastMode('shepherd', null)
  return plan
}

/** Record a retry after a shepherd-reported failure, for diagnostics. */
export function noteWindowsShepherdFallback(reason: string): void {
  warnWindowsTreeKillFallback(reason)
  setLastMode('taskkill', reason)
}
