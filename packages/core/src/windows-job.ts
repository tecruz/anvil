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
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { isAbsolute, join, resolve, win32 } from 'node:path'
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

/** Overall wall-clock budget for all privacy-gate work in one helper preparation. */
export const WINDOWS_SHEPHERD_GATE_BUDGET_MS = 30_000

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
            return CheckDir(args[1], args.Length > 2 ? args[2] : null);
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

        // If this shepherd is terminated between CreateProcessW(CREATE_SUSPENDED) above and
        // AssignProcessToJobObject below, the suspended target is orphaned: it never runs, but
        // it holds inherited pipe handles until it is cleaned up. This is an accepted
        // micro-window inherent to a user-mode shepherd.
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

    private static int CheckDir(string directory, string executable)
    {
        try
        {
            if (!Directory.Exists(directory))
            {
                Console.Error.WriteLine("check-dir-missing");
                return RESERVED_EXIT_CODE;
            }

            WindowsIdentity identity = WindowsIdentity.GetCurrent();
            SecurityIdentifier current = identity.User;
            if (current == null)
            {
                Console.Error.WriteLine("check-dir-owner");
                return RESERVED_EXIT_CODE;
            }

            // A non-elevated administrator token has Administrators as deny-only, so this is
            // true only when this process can actually act as an administrator.
            bool elevated = new WindowsPrincipal(identity).IsInRole(WindowsBuiltInRole.Administrator);

            int result = CheckObject(directory, true, current, elevated, "check-dir");
            if (result != 0)
            {
                return result;
            }

            if (executable != null && executable.Length > 0)
            {
                if (!File.Exists(executable))
                {
                    Console.Error.WriteLine("check-dir-exe-missing");
                    return RESERVED_EXIT_CODE;
                }
                result = CheckObject(executable, false, current, elevated, "check-dir-exe");
                if (result != 0)
                {
                    return result;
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

    private static int CheckObject(string path, bool directory, SecurityIdentifier current, bool elevated, string label)
    {
        FileSystemSecurity security;
        if (directory)
        {
            security = Directory.GetAccessControl(path);
        }
        else
        {
            security = File.GetAccessControl(path);
        }

        IdentityReference ownerReference = security.GetOwner(typeof(SecurityIdentifier));
        SecurityIdentifier owner = ownerReference as SecurityIdentifier;
        SecurityIdentifier system = new SecurityIdentifier("S-1-5-18");
        SecurityIdentifier administrators = new SecurityIdentifier("S-1-5-32-544");
        // The object must belong to this user. When the process is elevated, Windows records
        // the owner as BUILTIN\Administrators even though the token's user SID is unchanged;
        // accept that only for an actually elevated token, where it is the same human.
        bool ownerOk = owner != null && (owner.Equals(current) || (elevated && owner.Equals(administrators)));
        if (!ownerOk)
        {
            Console.Error.WriteLine(label + "-owner");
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
                Console.Error.WriteLine(label + "-ace");
                return RESERVED_EXIT_CODE;
            }
        }
        return 0;
    }
}`

/** SHA-256 of the embedded source, used as the cache key and integrity root. */
export const WINDOWS_SHEPHERD_SOURCE_SHA256 = createHash('sha256').update(WINDOWS_SHEPHERD_SOURCE, 'utf8').digest('hex')

/**
 * Access types that matter to the helper-directory privacy gate.
 *
 * SDDL has object-specific allow/deny ACEs (OA/OD) and callback variants (XA/XD); they mean
 * the same thing as A/D for this purpose. Audit/alarm ACEs are ignored.
 */
export type WindowsSddlAceType = 'allow' | 'deny'

export interface WindowsSddlAce {
  type: WindowsSddlAceType
  flags: string
  inheritOnly: boolean
  rights: number
  sid: string
}

/**
 * The FILE meaning of the generic SDDL access tokens (per the brief and winnt.h).
 *
 * The two-letter generic tokens (RP/WP/DT/LO/CR) are the directory-service names that share
 * these bit positions; the table deliberately interprets them with their FILE values. Any
 * unknown token is treated as all rights (SDDL_ALL_RIGHTS), so it fails closed rather than
 * silently ignoring a right.
 */
const SDDL_RIGHT_BITS: Readonly<Record<string, number>> = {
  CC: 0x1,
  DC: 0x2,
  LC: 0x4,
  SW: 0x8,
  RP: 0x10,
  WP: 0x20,
  DT: 0x40,
  LO: 0x80,
  CR: 0x100,
  SD: 0x10000,
  RC: 0x20000,
  WD: 0x40000,
  WO: 0x80000,
  GA: 0x10000000,
  GX: 0x20000000,
  GW: 0x40000000,
  GR: 0x80000000,
  FA: 0x1f01ff,
  FR: 0x120089,
  FW: 0x120116,
  FX: 0x1200a0,
}

/** An unknown rights token is treated as all rights, which fails every write-class check. */
const SDDL_ALL_RIGHTS = 0xffffffff

/** Well-known SDDL aliases. An unmapped alias is intentionally left as-is (untrusted). */
const SDDL_SID_ALIASES: Readonly<Record<string, string>> = {
  // LA is the machine's built-in Administrator (RID 500). Its SID depends on the machine, so
  // it stays the alias `LA`; see WINDOWS_TRUSTED_ALIAS_SIDS for why it is trusted.
  AC: 'S-1-15-2-1',
  AN: 'S-1-5-7',
  AO: 'S-1-5-32-548',
  AU: 'S-1-5-11',
  BA: 'S-1-5-32-544',
  BO: 'S-1-5-32-551',
  BU: 'S-1-5-32-545',
  CG: 'S-1-3-1',
  CO: 'S-1-3-0',
  IU: 'S-1-5-4',
  LS: 'S-1-5-19',
  LU: 'S-1-5-32-559',
  MU: 'S-1-5-32-558',
  NO: 'S-1-5-32-556',
  NS: 'S-1-5-20',
  NU: 'S-1-5-2',
  OW: 'S-1-3-4',
  PO: 'S-1-5-32-550',
  PS: 'S-1-5-10',
  RC: 'S-1-5-12',
  RE: 'S-1-5-32-552',
  RU: 'S-1-5-32-554',
  SI: 'S-1-5-32-560',
  SO: 'S-1-5-32-549',
  SU: 'S-1-5-6',
  SY: 'S-1-5-18',
  WD: 'S-1-1-0',
  WR: 'S-1-5-33',
}

function parseSddlRights(token: string): number {
  const trimmed = token.trim()
  if (trimmed === '') return 0
  if (/^0x[0-9a-f]+$/i.test(trimmed)) return Number.parseInt(trimmed.slice(2), 16)
  if (trimmed.length % 2 !== 0) return SDDL_ALL_RIGHTS
  let rights = 0
  for (let index = 0; index < trimmed.length; index += 2) {
    const bits = SDDL_RIGHT_BITS[trimmed.slice(index, index + 2).toUpperCase()]
    if (bits === undefined) return SDDL_ALL_RIGHTS
    rights |= bits
  }
  return rights
}

function parseSddlSid(token: string): string {
  const trimmed = token.trim().toUpperCase()
  if (/^S-1-[0-9]+(?:-[0-9]+)+$/.test(trimmed)) return trimmed
  return SDDL_SID_ALIASES[trimmed] ?? trimmed
}

/**
 * Parse one SDDL ACE, with or without its surrounding parentheses.
 *
 * The SID is always the last semicolon-separated field, which is also true for the
 * object-specific ACE shapes (they add GUID fields before it).
 */
export function parseWindowsSddlAce(ace: string): WindowsSddlAce | null {
  const trimmed = ace.trim().replace(/^\(/, '').replace(/\)$/, '')
  if (trimmed === '') return null
  const fields = trimmed.split(';')
  if (fields.length < 6) return null
  const typeToken = (fields[0] ?? '').trim().toUpperCase()
  let type: WindowsSddlAceType
  if (typeToken === 'D' || typeToken === 'OD' || typeToken === 'XD') type = 'deny'
  else if (typeToken === 'A' || typeToken === 'OA' || typeToken === 'XA') type = 'allow'
  else return null
  const flags = (fields[1] ?? '').trim().toUpperCase()
  const rights = parseSddlRights(fields[2] ?? '')
  const sid = parseSddlSid(fields[fields.length - 1] ?? '')
  if (sid === '') return null
  return { type, flags, inheritOnly: flags.includes('IO'), rights, sid }
}

/**
 * Parse a DACL-only SDDL string such as
 * `D:PAI(A;OICIIO;SDGXGWGR;;;AU)(A;;LC;;;AU)`.
 */
export function parseWindowsDaclSddl(sddl: string): WindowsSddlAce[] | null {
  const trimmed = sddl.trim()
  if (!/^D:/i.test(trimmed)) return null
  // `icacls /save` can append a SACL part (`S:PAI(ML;...)` for a mandatory label, or
  // `S:AINO_ACCESS_CONTROL`). It grants nothing, so the DACL ends at the first `S:` that is
  // outside an ACE. Its ACE types (ML, AU, ...) are not DACL types and must not be parsed as
  // such.
  let depth = 0
  let end = trimmed.length
  for (let index = 2; index < trimmed.length; index++) {
    const char = trimmed[index]
    if (char === '(') depth++
    else if (char === ')') depth--
    else if (depth === 0 && (char === 'S' || char === 's') && trimmed[index + 1] === ':') {
      end = index
      break
    }
  }
  const dacl = trimmed.slice(0, end)
  if (depth < 0 || /\([^()]*$/.test(dacl)) return null
  const aces: WindowsSddlAce[] = []
  for (const match of dacl.matchAll(/\(([^()]*)\)/g)) {
    const ace = parseWindowsSddlAce(match[1] ?? '')
    if (ace === null) return null
    aces.push(ace)
  }
  return aces
}

/**
 * Pick the DACL line out of an `icacls /save` file.
 *
 * The file is UTF-16LE with a BOM; line one names the saved path and line two is the
 * DACL-only SDDL. The caller decodes the UTF-16LE bytes.
 */
export function parseWindowsAclSave(content: string): string | null {
  const text = content.replace(/^\uFEFF/, '')
  const lines = text.split(/\r?\n/)
  const line = lines[1]?.trim() ?? ''
  return /^D:/i.test(line) ? line : null
}

/**
 * Parse `whoami /user /fo csv /nh` output.
 *
 * Account names can contain commas, so split the CSV properly and take the last field.
 */
export function parseWhoamiCsvSid(stdout: string): string | null {
  const text = stdout.replace(/^\uFEFF/, '').trim()
  const line = text.split(/\r?\n/)[0] ?? ''
  if (line === '') return null
  const fields: string[] = []
  let field = ''
  let quoted = false
  for (let index = 0; index < line.length; index++) {
    const char = line[index] as string
    if (quoted) {
      if (char === '"' && line[index + 1] === '"') {
        field += '"'
        index++
      } else if (char === '"') {
        quoted = false
      } else {
        field += char
      }
      continue
    }
    if (char === '"') {
      quoted = true
    } else if (char === ',') {
      fields.push(field)
      field = ''
    } else {
      field += char
    }
  }
  fields.push(field)
  const sid = (fields[fields.length - 1] ?? '').trim()
  return /^S-1-[0-9]+(-[0-9]+)+$/.test(sid) ? sid : null
}

/**
 * Write-class rights that an untrusted SID may never hold on the helper base, its children,
 * the helper directory, or the executable and sidecar.
 */
const HELPER_WRITE_RIGHTS = 0x2 | 0x4 | 0x10 | 0x40 | 0x100 | 0x10000 | 0x40000 | 0x80000 | 0x10000000 | 0x40000000

/**
 * Rights an untrusted SID may not hold on an ancestor above the helper base. Creating a new
 * entry there is normal (for example Authenticated Users on `C:\`), but deleting or
 * re-permissioning anything below it is not.
 */
const HELPER_ANCESTOR_RIGHTS = 0x40 | 0x10000 | 0x40000 | 0x80000 | 0x10000000 | 0x40000000

/** Extra rights refused on the parent of a component anvil is about to create. */
const HELPER_PRE_CREATE_RIGHTS = 0x2 | 0x4

export interface WindowsDaclEntry {
  path: string
  /** True for the helper base, everything below it, the exe and the sidecar. */
  protected: boolean
  /** True when this directory is the parent of a component anvil is about to create. */
  preCreateParent: boolean
  /** Null when the object does not exist. */
  aces: WindowsSddlAce[] | null
}

/**
 * SDDL aliases trusted alongside the current user, System and Administrators.
 *
 * `LA` is the machine's built-in Administrator account (RID 500). icacls reports it by alias
 * rather than SID, and on hosts where anvil runs as that account (GitHub's Windows runners run
 * as it) every profile directory is granted to `LA`. That account is a member of
 * BUILTIN\Administrators, which is already trusted and can take ownership of any object, so
 * trusting it adds no principal with more power than one the gate already trusts.
 */
const WINDOWS_TRUSTED_ALIAS_SIDS: readonly string[] = ['LA']

let lastPrivacyDetail: string | null = null

/** Why the last helper-location privacy check refused, for the warning and diagnostics. */
export function windowsHelperPrivacyDetail(): string | null {
  return lastPrivacyDetail
}

function refusePrivacy(detail: string): 'helper-dir-not-private' {
  lastPrivacyDetail = detail
  return 'helper-dir-not-private'
}

/**
 * Decide whether the DACLs collected for a helper path are private enough.
 *
 * Deny ACEs never grant anything, inherit-only ACEs apply to children rather than the object
 * itself, and the current user/System/Administrators are trusted. Any other allow ACE with a
 * forbidden right refuses the location.
 */
export function evaluateWindowsHelperDacls(
  entries: readonly WindowsDaclEntry[],
  trustedSids: readonly string[],
): string | null {
  const trusted = new Set(trustedSids.map((sid) => sid.toUpperCase()))
  for (const entry of entries) {
    if (entry.aces === null) continue
    let forbidden = entry.protected ? HELPER_WRITE_RIGHTS : HELPER_ANCESTOR_RIGHTS
    if (!entry.protected && entry.preCreateParent) forbidden |= HELPER_PRE_CREATE_RIGHTS
    for (const ace of entry.aces) {
      if (ace.type !== 'allow') continue
      if (ace.inheritOnly) continue
      if (trusted.has(ace.sid.toUpperCase())) continue
      if ((ace.rights & forbidden) !== 0) {
        const rights = `0x${(ace.rights & forbidden).toString(16)}`
        return refusePrivacy(`${entry.path} grants ${rights} to ${ace.sid}`)
      }
    }
  }
  return null
}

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

interface CompiledShepherd {
  ok: boolean
  exePath?: string
  reason?: string
  /**
   * sha256 of the executable this process wrote and installed. Absent when the compile lost a
   * race and accepted another process's already-installed pair, which still needs vetting on a
   * custom base.
   */
  compiledSha256?: string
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
  /** Test seam: overall privacy-gate budget for one helper preparation. */
  privacyGateBudgetMs?: number
  killProcessGroup?: (pid: number, signal: NodeJS.Signals) => boolean
  /** Test seam: when the leader is already gone, is `pid` currently a live process? */
  pidIsLive?: (pid: number) => boolean
  /** Test seam: does the process group still exist? Defaults to a `process.kill(-pid, 0)` probe. */
  pidGroupIsLive?: (pid: number) => boolean
  /** Bounded deadline for proving a direct child and its process group are gone. */
  teardownDeadlineMs?: number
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
  /**
   * Test seam: run `executable --check-dir dir targetExe`. The executable is the cached helper
   * (default base or a helper this process compiled) or a freshly compiled vetter (custom base
   * with a pre-existing cache).
   */
  checkWindowsHelperDir?: (executable: string, dir: string, targetExe: string) => Promise<boolean>
  /** Test seam: apply the owner-only ACL to the helper directory. */
  applyWindowsHelperDirAcl?: (dir: string) => Promise<void>
  /** Test seam: environment used for the helper directory and compiler resolution. */
  windowsEnv?: NodeJS.ProcessEnv
  /**
   * Test seam: run an absolute System32 tool (`icacls.exe`, `whoami.exe`).
   *
   * Defining this on a non-Windows host also turns on the Node-side DACL gate, so the
   * cross-OS tests can drive it without a real Windows ACL.
   */
  runWindowsTool?: (file: string, args: string[]) => Promise<{ stdout: string; stderr: string }>
  /** Test seam: lstat for the helper path chain. Defaults to `node:fs` lstatSync. */
  windowsLstat?: (path: string) => { isSymbolicLink: () => boolean }
} = {}

interface PrivacyGateBudget {
  /**
   * Charge before an external call. Returns the timeout cap for that call, or null when the
   * budget is exhausted (and records the detail for the warning).
   */
  charge(step: string): number | null
  /** Stop the clock while a compile runs: compiles have their own budget. */
  pause(): void
  /** Restart the clock after a compile. */
  resume(): void
  /** Record a per-call timeout caused by the budget's reduced cap. */
  timeout(step: string): void
}

function gateBudgetDetail(totalMs: number, step: string, elapsedMs: number): string {
  return `gate budget of ${totalMs} ms exhausted before ${step} (after ${elapsedMs} ms)`
}

function newPrivacyGateBudget(): PrivacyGateBudget {
  const total = cancellationHooks.privacyGateBudgetMs ?? WINDOWS_SHEPHERD_GATE_BUDGET_MS
  const startedAt = Date.now()
  let pausedAt: number | null = null
  let pausedMs = 0
  const elapsed = (): number => {
    const now = pausedAt ?? Date.now()
    return now - startedAt - pausedMs
  }
  return {
    charge(step) {
      const elapsedMs = elapsed()
      const remaining = total - elapsedMs
      if (remaining <= 0) {
        lastPrivacyDetail = gateBudgetDetail(total, step, elapsedMs)
        return null
      }
      return Math.min(WINDOWS_SHEPHERD_CHECK_DIR_TIMEOUT_MS, remaining)
    },
    pause() {
      if (pausedAt === null) pausedAt = Date.now()
    },
    resume() {
      if (pausedAt === null) return
      pausedMs += Date.now() - pausedAt
      pausedAt = null
    },
    timeout(step) {
      lastPrivacyDetail = gateBudgetDetail(total, step, elapsed())
    },
  }
}

let lastMode: WindowsTreeKillMode = { mode: 'taskkill', reason: 'undecided' }
const warned = new Set<string>()
const checkedHelperDirs = new Set<string>()
const privateHelperDirs = new Set<string>()
const helperInCheckoutForUse = new Map<string, boolean>()
const compilesInFlight = new Map<string, Promise<string | undefined>>()
/** Helper executables this process compiled and installed, keyed by dir + sha256. */
const compiledHelperShas = new Set<string>()
/** Cached executables a custom-base vetter accepted, keyed by dir + sha256. */
const vettedHelperShas = new Set<string>()
/** In-flight vetter preparation, shared by concurrent callers for one helper directory. */
const vettersInFlight = new Map<string, Promise<HelperVettingResult>>()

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
  privateHelperDirs.clear()
  helperInCheckoutForUse.clear()
  compilesInFlight.clear()
  compiledHelperShas.clear()
  vettedHelperShas.clear()
  vettersInFlight.clear()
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

function isWindowsStylePath(path: string): boolean {
  return /^[A-Za-z]:[\\/]/.test(path) || /^[\\/]{2}/.test(path)
}

function appendPath(base: string, ...parts: string[]): string {
  return isWindowsStylePath(base) ? win32.join(base, ...parts) : join(base, ...parts)
}

function resolveHelperBase(override: string): string {
  if (isWindowsStylePath(override) || process.platform === 'win32') return win32.resolve(override)
  return resolve(override)
}

export type WindowsHelperBaseKind = 'default' | 'custom'

function comparableWindowsPath(path: string): string {
  const normalised = win32.resolve(path)
  // Keep a drive root's trailing separator so the boundary test below still works.
  const trimmed = normalised.length > 3 ? normalised.replace(/[\\/]+$/, '') : normalised
  return trimmed.toLowerCase()
}

function isWindowsPathWithin(child: string, parent: string): boolean {
  const childPath = comparableWindowsPath(child)
  const parentPath = comparableWindowsPath(parent)
  if (childPath === parentPath) return true
  const boundary = parentPath.endsWith('\\') ? parentPath : `${parentPath}\\`
  return childPath.startsWith(boundary)
}

/**
 * Whether the helper base is the default per-user location or an explicit custom one.
 *
 * The default base is %LOCALAPPDATA% when it lies inside %USERPROFILE%. The user profile is
 * created by the system for this user, and the privacy gate has verified its DACL is private,
 * so no other account could have created a component or planted a file inside it. A custom
 * base (ANVIL_CONFIG_HOME set, LOCALAPPDATA outside the profile, or USERPROFILE missing) may
 * be a directory another account created, whose owner `icacls /save` cannot report.
 */
export function windowsHelperBaseKind(env: NodeJS.ProcessEnv = process.env): WindowsHelperBaseKind {
  const override = env.ANVIL_CONFIG_HOME
  if (override !== undefined && override !== '') return 'custom'
  const localAppData = env.LOCALAPPDATA ?? ''
  const userProfile = env.USERPROFILE ?? ''
  if (!/^[A-Za-z]:[\\/]/.test(localAppData) || !/^[A-Za-z]:[\\/]/.test(userProfile)) return 'custom'
  return isWindowsPathWithin(localAppData, userProfile) ? 'default' : 'custom'
}

/** The helper base and directory, or a named fallback reason. */
export function windowsHelperLocation(
  env: NodeJS.ProcessEnv = process.env,
): { ok: true; base: string; dir: string } | { ok: false; reason: string } {
  const override = env.ANVIL_CONFIG_HOME
  // A quote cannot appear in a Windows path, and it would break the shepherd's own parse of
  // its command line, so refuse it here with a named reason.
  if (override?.includes('"') === true || env.LOCALAPPDATA?.includes('"') === true) {
    return { ok: false, reason: 'helper-dir-invalid' }
  }
  if (override !== undefined && override !== '') {
    const base = resolveHelperBase(override)
    return { ok: true, base, dir: appendPath(base, 'helpers') }
  }
  const localAppData = env.LOCALAPPDATA ?? ''
  if (!/^[A-Za-z]:[\\/]/.test(localAppData)) return { ok: false, reason: 'localappdata-invalid' }
  const base = localAppData.replace(/[\\/]+$/, '')
  return { ok: true, base, dir: `${base}\\anvil\\helpers` }
}

/** The helper directory, or a named fallback reason. */
export function windowsHelperDir(
  env: NodeJS.ProcessEnv = process.env,
): { ok: true; dir: string } | { ok: false; reason: string } {
  const location = windowsHelperLocation(env)
  if (!location.ok) return location
  return { ok: true, dir: location.dir }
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

interface HelperPathChain {
  root: string
  paths: string[]
  /** Index into `paths` of the helper base itself. */
  baseIndex: number
}

interface HelperPathParts {
  root: string
  sep: string
  parts: string[]
}

function splitHelperPath(path: string): HelperPathParts | null {
  const drive = /^([A-Za-z]:)[\\/]?/.exec(path)
  if (drive !== null) {
    return {
      root: `${drive[1] as string}\\`,
      sep: '\\',
      parts: path
        .slice(drive[0].length)
        .split(/[\\/]+/)
        .filter((part) => part !== ''),
    }
  }
  if (/^[\\/]/.test(path)) {
    return {
      root: '/',
      sep: '/',
      parts: path.split(/[\\/]+/).filter((part) => part !== ''),
    }
  }
  return null
}

function buildHelperChain(base: string, dir: string): HelperPathChain | null {
  const dirInfo = splitHelperPath(dir)
  const baseInfo = splitHelperPath(base)
  if (dirInfo === null || baseInfo === null) return null
  if (dirInfo.root.toLowerCase() !== baseInfo.root.toLowerCase()) return null
  if (baseInfo.parts.length > dirInfo.parts.length) return null
  for (let index = 0; index < baseInfo.parts.length; index++) {
    if ((baseInfo.parts[index] ?? '').toLowerCase() !== (dirInfo.parts[index] ?? '').toLowerCase()) return null
  }
  const paths = [dirInfo.root]
  let current = dirInfo.root
  for (const part of dirInfo.parts) {
    current = current.endsWith('\\') || current.endsWith('/') ? `${current}${part}` : `${current}${dirInfo.sep}${part}`
    paths.push(current)
  }
  return { root: dirInfo.root, paths, baseIndex: baseInfo.parts.length }
}

function helperBaseAllowed(base: string): boolean {
  if (/^[A-Za-z]:[\\/]/.test(base)) return true
  // The helper runs only on Windows in production. Cross-OS tests may exercise this code
  // with a POSIX absolute path; anything that is not absolute is always refused.
  if (process.platform === 'win32') return false
  return isAbsolute(base)
}

function lstatHelperPath(path: string): { exists: boolean; symlink: boolean } {
  const probe = cancellationHooks.windowsLstat ?? lstatSync
  try {
    return { exists: true, symlink: probe(path).isSymbolicLink() }
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code
    if (code === 'ENOENT' || code === 'ENOTDIR') return { exists: false, symlink: false }
    throw err
  }
}

function defaultRunWindowsTool(
  file: string,
  args: string[],
  timeoutMs = WINDOWS_SHEPHERD_CHECK_DIR_TIMEOUT_MS,
): Promise<{ stdout: string; stderr: string }> {
  return execFileAsync(file, args, {
    windowsHide: true,
    shell: false,
    timeout: timeoutMs,
  })
}

function runWindowsTool(file: string, args: string[]): Promise<{ stdout: string; stderr: string }> {
  return (cancellationHooks.runWindowsTool ?? defaultRunWindowsTool)(file, args)
}

function isWindowsToolTimeout(err: unknown): boolean {
  const e = err as { killed?: boolean; code?: string | number; signal?: string; name?: string }
  return (
    e !== null &&
    typeof e === 'object' &&
    (e.killed === true ||
      e.code === 'ETIMEDOUT' ||
      e.signal === 'SIGTERM' ||
      e.signal === 'SIGKILL' ||
      e.name === 'TimeoutError')
  )
}

/**
 * Run one System32 tool within the privacy-gate budget.
 *
 * The default runner is capped at the smaller of the normal per-call timeout and the budget's
 * remaining time. A timeout that fires under that reduced cap is the budget's, not the tool's,
 * so it maps to `privacy-gate-timeout` instead of today's refusal path. Hooked runners are
 * bounded by the pre-call charge only.
 */
async function runWindowsToolBounded(
  file: string,
  args: string[],
  budget: PrivacyGateBudget,
  step: string,
): Promise<{ stdout: string; stderr: string } | 'privacy-gate-timeout'> {
  const cap = budget.charge(step)
  if (cap === null) return 'privacy-gate-timeout'
  const hook = cancellationHooks.runWindowsTool
  if (hook !== undefined) return hook(file, args)
  try {
    return await defaultRunWindowsTool(file, args, cap)
  } catch (err) {
    if (isWindowsToolTimeout(err)) {
      const remaining = budget.charge(step)
      if (remaining === null) return 'privacy-gate-timeout'
      // The timer can fire a moment before the cap it was given. Only a cap the budget
      // reduced is proof that the budget, not the tool's own 10 s, was the binding deadline.
      if (cap < WINDOWS_SHEPHERD_CHECK_DIR_TIMEOUT_MS) {
        budget.timeout(step)
        return 'privacy-gate-timeout'
      }
    }
    throw err
  }
}

async function currentWindowsUserSid(
  env: NodeJS.ProcessEnv,
  budget?: PrivacyGateBudget,
): Promise<string | 'privacy-gate-timeout'> {
  const whoami = `${systemRootPath(env)}\\System32\\whoami.exe`
  let stdout: string
  if (budget === undefined) {
    stdout = (await runWindowsTool(whoami, ['/user', '/fo', 'csv', '/nh'])).stdout
  } else {
    const result = await runWindowsToolBounded(whoami, ['/user', '/fo', 'csv', '/nh'], budget, 'whoami.exe')
    if (result === 'privacy-gate-timeout') return result
    stdout = result.stdout
  }
  const sid = parseWhoamiCsvSid(String(stdout))
  if (sid === null) throw new Error('whoami did not name a SID')
  return sid
}

async function saveWindowsAcl(
  path: string,
  env: NodeJS.ProcessEnv,
  budget?: PrivacyGateBudget,
): Promise<WindowsSddlAce[] | null | 'privacy-gate-timeout'> {
  const icacls = `${systemRootPath(env)}\\System32\\icacls.exe`
  const temp = mkdtempSync(join(tmpdir(), 'anvil-acl-'))
  const saveFile = join(temp, 'acl.txt')
  try {
    if (budget === undefined) {
      await runWindowsTool(icacls, [path, '/save', saveFile])
    } else {
      const result = await runWindowsToolBounded(icacls, [path, '/save', saveFile], budget, `icacls /save ${path}`)
      if (result === 'privacy-gate-timeout') return result
    }
    const sddl = parseWindowsAclSave(readFileSync(saveFile).toString('utf16le'))
    if (sddl === null) return null
    return parseWindowsDaclSddl(sddl)
  } finally {
    try {
      rmSync(temp, { recursive: true, force: true })
    } catch {
      // The directory is data-only and inside the OS temp dir; a failed cleanup is not a
      // reason to trust the ACL that was just read.
    }
  }
}

/**
 * The Node-side helper-directory privacy gate.
 *
 * This runs before anything in the helper location is created, ACL-rewritten or executed.
 * It walks the existing chain from the volume root to the helper directory, plus the exe and
 * sidecar when present, refuses symlinks/junctions at and below the base, and reads every DACL
 * with `icacls /save` (never by running the helper). The returned string is a fallback reason,
 * or null when the location is acceptable.
 *
 * Residual (also named in the CHANGELOG): a same-user writer is accepted by ADR-0031. The gate
 * cannot report an object's owner, so a pre-existing tree created by another account can pass
 * it. A custom helper base is closed for that case before first use by the vetter in
 * `ensureWindowsShepherd`; a default base is inside the system-created, gate-verified user
 * profile.
 */
export async function checkWindowsHelperPrivacy(
  base: string,
  dir: string,
  exePath: string,
  sidecarPath: string,
  env: NodeJS.ProcessEnv = process.env,
  budget: PrivacyGateBudget = newPrivacyGateBudget(),
): Promise<string | null> {
  lastPrivacyDetail = null
  if (!helperBaseAllowed(base)) return refusePrivacy(`base ${base} is not drive-absolute`)
  const chain = buildHelperChain(base, dir)
  if (chain === null) return refusePrivacy(`${dir} is not below ${base}`)

  try {
    const states = chain.paths.map((path) => ({ path, ...lstatHelperPath(path) }))
    const exe = lstatHelperPath(exePath)
    const sidecar = lstatHelperPath(sidecarPath)

    for (let index = chain.baseIndex; index < states.length; index++) {
      if (states[index]?.symlink === true) return 'helper-dir-reparse-point'
    }
    if (exe.symlink || sidecar.symlink) return 'helper-dir-reparse-point'

    // On a non-Windows test host the gate is only active when a runner hook is present;
    // production Windows always enforces it.
    if (process.platform !== 'win32' && cancellationHooks.runWindowsTool === undefined) return null

    const preCreateParents = new Set<number>()
    for (let index = 1; index < states.length; index++) {
      if (states[index]?.exists !== true) preCreateParents.add(index - 1)
    }
    if (exe.exists !== true || sidecar.exists !== true) preCreateParents.add(states.length - 1)

    const sid = await currentWindowsUserSid(env, budget)
    if (sid === 'privacy-gate-timeout') return sid
    const trusted = [sid, 'S-1-5-18', 'S-1-5-32-544', ...WINDOWS_TRUSTED_ALIAS_SIDS]
    const entries: WindowsDaclEntry[] = []
    for (let index = 0; index < states.length; index++) {
      const state = states[index]
      if (state === undefined || !state.exists) continue
      const aces = await saveWindowsAcl(state.path, env, budget)
      if (aces === 'privacy-gate-timeout') return aces
      if (aces === null) return refusePrivacy(`cannot read the DACL of ${state.path}`)
      entries.push({
        path: state.path,
        protected: index >= chain.baseIndex,
        preCreateParent: preCreateParents.has(index),
        aces,
      })
    }
    if (exe.exists) {
      const aces = await saveWindowsAcl(exePath, env, budget)
      if (aces === 'privacy-gate-timeout') return aces
      if (aces === null) return refusePrivacy(`cannot read the DACL of ${exePath}`)
      entries.push({ path: exePath, protected: true, preCreateParent: false, aces })
    }
    if (sidecar.exists) {
      const aces = await saveWindowsAcl(sidecarPath, env, budget)
      if (aces === 'privacy-gate-timeout') return aces
      if (aces === null) return refusePrivacy(`cannot read the DACL of ${sidecarPath}`)
      entries.push({ path: sidecarPath, protected: true, preCreateParent: false, aces })
    }
    return evaluateWindowsHelperDacls(entries, trusted)
  } catch (err) {
    return refusePrivacy(`check failed: ${err instanceof Error ? err.message : String(err)}`)
  }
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
  const detail =
    (reason === 'helper-dir-not-private' || reason === 'privacy-gate-timeout') && lastPrivacyDetail !== null
      ? `: ${lastPrivacyDetail}`
      : ''
  warnOnce(
    `fallback:${reason}`,
    `Windows cancellation is using taskkill /T because the job-object shepherd is unavailable (${reason}${detail}). taskkill /T cannot reach descendants after the leader exits.`,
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

function defaultApplyAcl(
  dir: string,
  env: NodeJS.ProcessEnv,
  budget: PrivacyGateBudget,
): Promise<'privacy-gate-timeout' | null> {
  if (process.platform !== 'win32') return Promise.resolve(null)
  return (async () => {
    const icacls = `${systemRootPath(env)}\\System32\\icacls.exe`
    const sid = await currentWindowsUserSid(env, budget)
    if (sid === 'privacy-gate-timeout') return sid
    const result = await runWindowsToolBounded(
      icacls,
      [dir, '/inheritance:r', '/grant:r', `*${sid}:(OI)(CI)F`, '*S-1-5-18:(OI)(CI)F'],
      budget,
      `icacls ${dir} (ACL write)`,
    )
    return result === 'privacy-gate-timeout' ? result : null
  })()
}

function defaultCheckHelperDir(
  executable: string,
  dir: string,
  targetExe: string,
  _env: NodeJS.ProcessEnv,
  timeoutMs = WINDOWS_SHEPHERD_CHECK_DIR_TIMEOUT_MS,
): Promise<boolean> {
  if (process.platform !== 'win32') return Promise.resolve(true)
  return execFileAsync(executable, ['--check-dir', dir, targetExe], {
    windowsHide: true,
    shell: false,
    timeout: timeoutMs,
  }).then(
    () => true,
    (err: unknown) => {
      if (timeoutMs < WINDOWS_SHEPHERD_CHECK_DIR_TIMEOUT_MS && isWindowsToolTimeout(err)) throw err
      // Name the cause in the one-time warning: the helper's own reason token, or why it
      // could not run (timeout, launch failure).
      const e = err as { stderr?: unknown; message?: unknown }
      const token = typeof e.stderr === 'string' ? e.stderr.trim().split(/\r?\n/)[0] : ''
      lastPrivacyDetail = `--check-dir: ${token !== '' ? token : String(e.message ?? err)}`
      return false
    },
  )
}

async function applyHelperAcl(
  dir: string,
  env: NodeJS.ProcessEnv,
  budget: PrivacyGateBudget,
): Promise<'privacy-gate-timeout' | null> {
  const timeout = budget.charge(`icacls ${dir} (ACL write)`)
  if (timeout === null) return 'privacy-gate-timeout'
  const hook = cancellationHooks.applyWindowsHelperDirAcl
  if (hook !== undefined) {
    await hook(dir)
    return null
  }
  return defaultApplyAcl(dir, env, budget)
}

async function checkHelperDir(
  executable: string,
  dir: string,
  targetExe: string,
  env: NodeJS.ProcessEnv,
  budget: PrivacyGateBudget,
): Promise<boolean | 'privacy-gate-timeout'> {
  const timeout = budget.charge(`--check-dir ${dir}`)
  if (timeout === null) return 'privacy-gate-timeout'
  const hook = cancellationHooks.checkWindowsHelperDir
  if (hook !== undefined) return hook(executable, dir, targetExe)
  try {
    return await defaultCheckHelperDir(executable, dir, targetExe, env, timeout)
  } catch (err) {
    if (isWindowsToolTimeout(err) && timeout < WINDOWS_SHEPHERD_CHECK_DIR_TIMEOUT_MS) {
      budget.timeout(`--check-dir ${dir}`)
      return 'privacy-gate-timeout'
    }
    throw err
  }
}

async function compileShepherd(
  env: NodeJS.ProcessEnv,
  dir: string,
  exePath: string,
  sidecarPath: string,
): Promise<CompiledShepherd> {
  const existing = compilesInFlight.get(exePath)
  if (existing !== undefined) {
    try {
      const compiledSha256 = await existing
      return compiledSha256 === undefined ? { ok: true, exePath } : { ok: true, exePath, compiledSha256 }
    } catch (err) {
      return { ok: false, reason: (err as { reason?: string }).reason ?? 'compile-failed' }
    }
  }

  const run = async (): Promise<string | undefined> => {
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
      // its complete pair is just as good as ours: verify it instead of replacing it. Track
      // whether the final file is the exact one this process wrote, because only that file
      // may skip the custom-base vetter below.
      let installed = installFile(tempExe, finalExe)
      let compiledHere = installed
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
            compiledHere = installed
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
      return compiledHere ? installedSha : undefined
    } finally {
      rmSync(sourcePath, { force: true })
      rmSync(tempExe, { force: true })
      rmSync(tempSidecar, { force: true })
    }
  }

  const promise = run()
  compilesInFlight.set(exePath, promise)
  try {
    const compiledSha256 = await promise
    return compiledSha256 === undefined ? { ok: true, exePath } : { ok: true, exePath, compiledSha256 }
  } catch (err) {
    return { ok: false, reason: (err as { reason?: string }).reason ?? 'compile-failed' }
  } finally {
    if (compilesInFlight.get(exePath) === promise) compilesInFlight.delete(exePath)
  }
}

interface HelperVettingResult {
  ok: boolean
  reason?: 'helper-dir-not-private' | 'helper-vetter-failed' | 'privacy-gate-timeout'
}

/**
 * Compile a fresh vetter in a private temp directory and use it to check a cached helper.
 *
 * The vetter is created by this process, so it is owned by this process regardless of who
 * created the custom helper base. It checks the owner and DACL of the helper directory and
 * the cached executable without ever executing the cached executable first.
 */
async function runVetter(
  env: NodeJS.ProcessEnv,
  dir: string,
  exePath: string,
  budget: PrivacyGateBudget,
): Promise<HelperVettingResult> {
  let vetterDir: string | undefined
  try {
    const tempBase = tmpdir()
    vetterDir = mkdtempSync(join(tempBase, 'anvil-vetter-'))
    const vetterExe = join(vetterDir, 'anvil-vetter.exe')
    const vetterSidecar = join(vetterDir, 'anvil-vetter.json')

    lastPrivacyDetail = null
    const gateReason = await checkWindowsHelperPrivacy(tempBase, vetterDir, vetterExe, vetterSidecar, env, budget)
    if (gateReason === 'privacy-gate-timeout') return { ok: false, reason: gateReason }
    if (gateReason !== null) {
      lastPrivacyDetail = null
      return { ok: false, reason: 'helper-vetter-failed' }
    }
    const aclReason = await applyHelperAcl(vetterDir, env, budget)
    if (aclReason !== null) return { ok: false, reason: aclReason }

    // Compiles have their own budget (ADR-0031 decision 8), so the gate clock is stopped.
    let compiled: CompiledShepherd
    budget.pause()
    try {
      compiled = await compileShepherd(env, vetterDir, vetterExe, vetterSidecar)
    } finally {
      budget.resume()
    }
    if (!compiled.ok || compiled.exePath === undefined) {
      return { ok: false, reason: 'helper-vetter-failed' }
    }
    let vetterSha: string
    try {
      vetterSha = sha256File(vetterExe)
    } catch {
      return { ok: false, reason: 'helper-vetter-failed' }
    }
    if (compiled.compiledSha256 !== undefined && compiled.compiledSha256 !== vetterSha) {
      return { ok: false, reason: 'helper-vetter-failed' }
    }

    lastPrivacyDetail = null
    let accepted: boolean | 'privacy-gate-timeout'
    try {
      accepted = await checkHelperDir(vetterExe, dir, exePath, env, budget)
    } catch (err) {
      const e = err as { stderr?: unknown; message?: unknown }
      const token = typeof e.stderr === 'string' ? e.stderr.trim().split(/\r?\n/)[0] : ''
      lastPrivacyDetail = `--check-dir: ${token !== '' ? token : String(e.message ?? err)}`
      return { ok: false, reason: 'helper-dir-not-private' }
    }
    if (accepted === 'privacy-gate-timeout') return { ok: false, reason: accepted }
    if (!accepted) {
      if (lastPrivacyDetail === null) lastPrivacyDetail = '--check-dir: vetter-refused'
      return { ok: false, reason: 'helper-dir-not-private' }
    }
    return { ok: true }
  } catch {
    return { ok: false, reason: 'helper-vetter-failed' }
  } finally {
    if (vetterDir !== undefined) {
      try {
        rmSync(vetterDir, { recursive: true, force: true })
      } catch {
        // Best effort: the directory lives in the OS temp directory.
      }
    }
  }
}

async function vetCachedHelper(
  env: NodeJS.ProcessEnv,
  dir: string,
  exePath: string,
  budget: PrivacyGateBudget,
): Promise<HelperVettingResult> {
  const existing = vettersInFlight.get(dir)
  // Concurrent prepares share one in-flight vetter. A joining caller cannot charge its own
  // budget against the shared work; the owner's budget bounds it.
  if (existing !== undefined) return existing
  const promise = runVetter(env, dir, exePath, budget)
  vettersInFlight.set(dir, promise)
  try {
    return await promise
  } finally {
    if (vettersInFlight.get(dir) === promise) vettersInFlight.delete(dir)
  }
}

/**
 * Ensure a verified helper exists and its directory is safe to use.
 *
 * The privacy gate is decided here, in Node, before anything in the location is created,
 * ACL-rewritten or executed. Creation and the owner-only ACL are hardening that happen only
 * after the gate accepts the location. Verification of the exe bytes happens immediately
 * before returning; the caller only has to await the `spawn` that follows.
 *
 * Residuals (also named in the CHANGELOG): a same-user writer is accepted by ADR-0031. The
 * Node gate cannot report an object's owner, so a pre-existing tree created by another account
 * can pass it. A custom base (ANVIL_CONFIG_HOME, or LOCALAPPDATA outside the user profile) is
 * therefore vetted before its cached executable first runs: this process compiles a fresh
 * vetter in a private temp directory (one extra compile per process) and uses it to check the
 * owner and DACL of both the helper directory and the cached exe. A default base is inside the
 * system-created user profile, whose private DACL the gate has verified, so no other account
 * could have created a component or planted a file there. A cache created while elevated is
 * owned by Administrators and is refused for later non-elevated runs (a loud taskkill fallback)
 * until the helpers directory is deleted. A shepherd terminated between CREATE_SUSPENDED and
 * job assignment leaves the suspended target orphaned; it never runs.
 */
export async function ensureWindowsShepherd(env: NodeJS.ProcessEnv = process.env): Promise<WindowsShepherdResult> {
  const prepared = cancellationHooks.prepareWindowsShepherd
  if (prepared !== undefined) return prepared(env)

  // One budget bounds all gate/ACL/check-dir work in this preparation. Compiles are excluded
  // below, keeping their own named 30 s budget.
  const budget = newPrivacyGateBudget()

  const location = windowsHelperLocation(env)
  if (!location.ok) return { ok: false, reason: location.reason }
  const { base, dir } = location
  const baseKind = windowsHelperBaseKind(env)

  // Refuse before creating anything: an ANVIL_CONFIG_HOME inside a repository must not
  // acquire an `helpers` directory there, even transiently.
  let inside = helperInCheckoutForUse.get(dir)
  if (inside === undefined) {
    inside = isInsideGitCheckout(dir)
    helperInCheckoutForUse.set(dir, inside)
  }
  if (inside) return { ok: false, reason: 'helper-dir-in-checkout' }

  const names = windowsShepherdNames()
  const exePath = appendPath(dir, names.exe)
  const sidecarPath = appendPath(dir, names.sidecar)

  const vetPrivacy = async (force: boolean): Promise<string | null> => {
    if (!force && privateHelperDirs.has(dir)) return null
    const reason = await checkWindowsHelperPrivacy(base, dir, exePath, sidecarPath, env, budget)
    if (reason === null) privateHelperDirs.add(dir)
    else privateHelperDirs.delete(dir)
    return reason
  }

  // (a)/(b): the location is judged before mkdir, icacls or the helper itself runs.
  const dirty = await vetPrivacy(false)
  if (dirty !== null) return { ok: false, reason: dirty }

  // (c): only now create what is missing, one level at a time.
  const chain = buildHelperChain(base, dir)
  if (chain === null) return { ok: false, reason: 'helper-dir-not-private' }
  try {
    for (const path of chain.paths.slice(1)) {
      try {
        mkdirSync(path)
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'EEXIST') {
          return { ok: false, reason: 'helper-dir-create-failed' }
        }
      }
    }
  } catch {
    return { ok: false, reason: 'helper-dir-create-failed' }
  }

  // The owner-only ACL is applied once per directory per process, whether we created it now
  // or it survived from an earlier run. It is hardening: the gate above already refused a
  // pre-existing directory that was writable by another account.
  if (!checkedHelperDirs.has(dir)) {
    try {
      const aclReason = await applyHelperAcl(dir, env, budget)
      if (aclReason !== null) return { ok: false, reason: aclReason }
    } catch {
      return { ok: false, reason: 'helper-dir-not-private' }
    }
  }

  let verification = verifyWindowsShepherd(exePath, sidecarPath)
  if (!verification.ok) {
    // Re-run the gate before every compile, because compiling writes into the location.
    const rechecked = await vetPrivacy(true)
    if (rechecked !== null) return { ok: false, reason: rechecked }
    // A concurrent preparation may have installed a valid helper while the gate above was
    // reading ACLs; verify again so it is used rather than compiled a second time.
    verification = verifyWindowsShepherd(exePath, sidecarPath)
    if (!verification.ok) {
      // Compiles have their own budget (ADR-0031 decision 8), so the gate clock is stopped.
      let compiled: CompiledShepherd
      budget.pause()
      try {
        compiled = await compileShepherd(env, dir, exePath, sidecarPath)
      } finally {
        budget.resume()
      }
      if (!compiled.ok) return compiled
      if (compiled.compiledSha256 !== undefined) {
        compiledHelperShas.add(`${dir}\0${compiled.compiledSha256}`)
      }
    }
    // (c): re-vet the exe and sidecar DACLs after compiling, before first execution.
    const afterCompile = await vetPrivacy(true)
    if (afterCompile !== null) return { ok: false, reason: afterCompile }
    verification = verifyWindowsShepherd(exePath, sidecarPath)
    if (!verification.ok) return { ok: false, reason: 'helper-verify-failed' }
  }

  const trustedKey =
    baseKind === 'custom'
      ? (() => {
          try {
            return `${dir}\0${sha256File(exePath)}`
          } catch {
            return null
          }
        })()
      : null
  if (baseKind === 'custom' && trustedKey === null) {
    return { ok: false, reason: 'helper-verify-failed' }
  }

  if (baseKind === 'default' || (trustedKey !== null && compiledHelperShas.has(trustedKey))) {
    // Default base, or an executable this process just wrote and verified: its own
    // `--check-dir` is acceptable.
    if (!checkedHelperDirs.has(dir)) {
      const privateDir = await checkHelperDir(exePath, dir, exePath, env, budget)
      if (privateDir === 'privacy-gate-timeout') return { ok: false, reason: privateDir }
      if (!privateDir) return { ok: false, reason: 'helper-dir-not-private' }
      checkedHelperDirs.add(dir)
    }
  } else {
    // Custom base with a pre-existing cache: never execute the cached exe before a fresh,
    // privately compiled vetter has checked its owner and DACL.
    if (trustedKey === null || !vettedHelperShas.has(trustedKey)) {
      const vetted = await vetCachedHelper(env, dir, exePath, budget)
      if (!vetted.ok) {
        return { ok: false, reason: vetted.reason ?? 'helper-vetter-failed' }
      }
      if (trustedKey !== null) vettedHelperShas.add(trustedKey)
      checkedHelperDirs.add(dir)
    }
  }

  return { ok: true, exePath }
}

function isAbsoluteWindowsApplicationPath(path: string): boolean {
  return /^[A-Za-z]:[\\/]/.test(path) || /^[\\/]{2}/.test(path)
}

function resolveApplicationPath(
  target: WindowsShepherdTarget,
): { ok: true; path: string } | { ok: false; reason: string } {
  const candidate = target.isShim ? target.file : target.resolvedPath
  if (target.isShim) {
    // A shim runs through ComSpec. It must already be drive-absolute and quote-free; a PATH
    // search here would differ from libuv and could pick up an unintended cmd.exe.
    if (!/^[A-Za-z]:[\\/]/.test(candidate) || candidate.includes('"')) {
      return { ok: false, reason: 'app-path-not-absolute' }
    }
    return { ok: true, path: candidate }
  }
  if (candidate.includes('"')) return { ok: false, reason: 'app-path-contains-quote' }
  // CreateProcessW resolves a relative lpApplicationName against the parent's current
  // directory, not options.cwd, so following the shepherd path would sometimes run a different
  // executable than the direct/taskkill paths. Refuse relative application paths instead.
  if (isAbsoluteWindowsApplicationPath(candidate)) return { ok: true, path: candidate }
  // Cross-OS tests drive this decision with process.execPath on a POSIX host. A real POSIX
  // absolute path is not relative; accept it only there. Production Windows never reaches this.
  if (process.platform !== 'win32' && isAbsolute(candidate)) return { ok: true, path: candidate }
  return { ok: false, reason: 'app-path-not-absolute' }
}

function abortable<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(abortError())
  return new Promise<T>((resolvePromise, rejectPromise) => {
    let done = false
    // The abort callback always runs on a later dispatch, so `listener` is assigned by then.
    const listener = addAbortListener(signal, () => {
      if (done) return
      done = true
      listener[Symbol.dispose]()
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
 *
 * `_targetEnv` and `_cwd` are kept so the call site reads the same as the rest of the Windows
 * path. The kill-switch/helper environment intentionally comes from `process.env` (via the
 * test hook), and `_cwd` is unused because a relative application path is refused rather than
 * resolved against it.
 */
export async function decideWindowsTreeKill(
  target: WindowsShepherdTarget,
  _targetEnv: NodeJS.ProcessEnv,
  _cwd: string | undefined,
  signal: AbortSignal,
): Promise<WindowsRunPlan> {
  const helperEnv = cancellationHooks.windowsEnv ?? process.env
  const killSwitch = helperEnv.ANVIL_WINDOWS_TREE_KILL
  if (killSwitch === 'taskkill') {
    setLastMode('taskkill', 'kill-switch')
    return { mode: 'taskkill', reason: 'kill-switch' }
  }
  if (killSwitch !== undefined && killSwitch !== '') warnUnknownKillSwitch(killSwitch)

  const application = resolveApplicationPath(target)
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
