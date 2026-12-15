# A background sampler for the Windows CI jobs (#1249).
#
# Some Windows runs lose about ten seconds at once in unrelated in-memory tests. This records what
# the machine did then, and gives no verdict on it: it wakes every 250 ms, and when a wake-up comes
# more than a second late it writes one line with the gap on the monotonic clock and on the wall
# clock, the busy and idle CPU time the system counted over the same gap, the cores, how long its
# own reads took, and as hints the processes that gained the most CPU, free memory and disk queue.
#
# Plugin tests also stall with no such gap: two test processes fall silent together for about 5 s
# while the machine keeps running (#1786). So the loop also keeps one line a second of the system's
# CPU, each disk, and what the claude processes used and wait for, and stop prints the stretches in
# which those used the least CPU, and their CPU and the disks for every second. In a sample, `at`, each
# disk's queue and what the threads do (`main`, `threads`) are the moment it ended, and the rest counts over the
# `ms` before it. Samples are a little over a second apart, so now and then a second has none and the next covers it.
#
#   ci-sampler.ps1 start <dir>   start the loop in the background and return at once
#   ci-sampler.ps1 run <dir> [-TickMs 250] [-GapMs 1000] [-SnapshotMs 2000] [-SampleMs 1000]   the loop itself
#   ci-sampler.ps1 stop <dir>    ask the loop to stop and wait up to 3 s (it never ends it), then
#                                print a summary, at most 20 gap lines, and, when two claude
#                                processes ran at once, at most 21 samples and two lines a minute
#                                (the two lines also when the process list is unknown)
#
# Files in <dir>: gaps.jsonl (one line per gap), samples.jsonl (one line per sample), alive.json (the
# counts, at the first tick, every 10 s and on the way out, as the samples are), stop.
param(
  [Parameter(Position = 0)][string]$Mode = '',
  [Parameter(Position = 1)][string]$Dir = '',
  [int]$TickMs = 250,
  [int]$GapMs = 1000,
  [int]$SnapshotMs = 2000,
  [int]$SampleMs = 1000,
  # Tests only: an extra wait inside each periodic snapshot, standing in for a VM pause there.
  [int]$SnapshotDelayMs = 0
)
$ErrorActionPreference = 'Continue'

if (-not $Dir -or @('start', 'run', 'stop') -notcontains $Mode) {
  Write-Output 'usage: ci-sampler.ps1 start|run|stop <dir>'
  exit 0
}

# Process id -> @{ name; cpu } (total processor time in ms). A process that exits or denies
# access while we read it is skipped: one bad process must not lose the whole snapshot.
function Get-CpuSnapshot {
  $snap = @{}
  foreach ($p in [System.Diagnostics.Process]::GetProcesses()) {
    try { $snap[$p.Id] = @{ name = $p.ProcessName; cpu = [math]::Round($p.TotalProcessorTime.TotalMilliseconds) } } catch { }
    finally { $p.Dispose() }
  }
  return $snap
}

# The ten processes that gained the most CPU between two snapshots, and the sum over those still
# running at the second one. A process that ran and exited in between is in neither.
function Get-CpuGain($before, $after) {
  $rows = @()
  $total = 0
  foreach ($id in $after.Keys) {
    $was = 0
    if ($before.ContainsKey($id) -and $before[$id].name -eq $after[$id].name) { $was = $before[$id].cpu }
    $gain = $after[$id].cpu - $was
    if ($gain -gt 0) {
      $total += $gain
      $rows += [pscustomobject]@{ name = $after[$id].name; id = [int]$id; cpuMs = [int]$gain }
    }
  }
  $top = @($rows | Sort-Object cpuMs -Descending | Select-Object -First 10)
  return @{ top = $top; total = [int]$total }
}

# UTF-8 without a byte order mark, which Windows PowerShell 5.1's -Encoding utf8 would add.
$noBom = New-Object System.Text.UTF8Encoding $false
$aliveFile = Join-Path $Dir 'alive.json'
$gapFile = Join-Path $Dir 'gaps.jsonl'
$sampleFile = Join-Path $Dir 'samples.jsonl'

if ($Mode -eq 'start') {
  New-Item -ItemType Directory -Force -Path $Dir | Out-Null
  $dirFull = (Resolve-Path -LiteralPath $Dir).Path
  Remove-Item -LiteralPath (Join-Path $dirFull 'stop') -Force -ErrorAction SilentlyContinue
  # The same PowerShell that runs this script, so it also works where only powershell.exe exists.
  $exe = (Get-Process -Id $PID).Path
  # Start-Process joins the arguments with spaces and quotes none, so the two paths are quoted here.
  $child = Start-Process -FilePath $exe -WindowStyle Hidden -PassThru -ArgumentList @(
    '-NoProfile', '-File', "`"$PSCommandPath`"", 'run', "`"$dirFull`"",
    '-TickMs', $TickMs, '-GapMs', $GapMs, '-SnapshotMs', $SnapshotMs, '-SampleMs', $SampleMs)
  Write-Output "sampler started (pid $($child.Id)), recording to $dirFull"
  exit 0
}

if ($Mode -eq 'run') {
  New-Item -ItemType Directory -Force -Path $Dir | Out-Null
  # .NET file calls resolve a relative path against the process folder, not PowerShell's.
  $Dir = (Resolve-Path -LiteralPath $Dir).Path
  $aliveFile = Join-Path $Dir 'alive.json'
  $gapFile = Join-Path $Dir 'gaps.jsonl'
  $sampleFile = Join-Path $Dir 'samples.jsonl'
  $stopFile = Join-Path $Dir 'stop'
  # The system's CPU time summed over all cores. If it cannot be read, the two fields stay null.
  $hasSystemTimes = $false
  try {
    Add-Type -Namespace AgentBoardSampler -Name Native -ErrorAction Stop -MemberDefinition '[System.Runtime.InteropServices.DllImport("kernel32.dll")] public static extern bool GetSystemTimes(out long idle, out long kernel, out long user);'
    $hasSystemTimes = $true
  } catch { }
  function Get-SystemTimes {
    if (-not $hasSystemTimes) { return $null }
    [long]$idle = 0; [long]$kernel = 0; [long]$user = 0
    try { if (-not [AgentBoardSampler.Native]::GetSystemTimes([ref]$idle, [ref]$kernel, [ref]$user)) { return $null } } catch { return $null }
    # Kernel time includes idle time; the values are in 100 ns units.
    return @{ busy = ($kernel + $user - $idle) / 10000; idle = $idle / 10000 }
  }
  $state = [ordered]@{ ticks = 0; gaps = 0; saved = 0; gapMs = $GapMs; maxGapMs = 0; samples = 0; samplesSaved = 0; samplesError = $null; ended = $false }
  function Write-Alive {
    try { [System.IO.File]::WriteAllText($aliveFile, ($state | ConvertTo-Json -Compress) + "`n", $noBom) } catch { }
  }
  # One sample is a few direct calls and no new process: one lists every process with its CPU time, bytes
  # and threads, one per disk gives its queue and idle time, one gives the system's CPU time. A few
  # milliseconds in all, where Get-Counter or Get-CimInstance takes hundreds. The first sample only sets where
  # the next one counts from. The process list's layout is not promised by Windows, so each read is checked
  # against documented calls for this very process, made just before and just after; a part that fails, or does
  # not agree, is null in the sample, never 0.
  $samples = New-Object System.Collections.Generic.List[string]
  $canSample = $false
  try {
    Add-Type -ErrorAction Stop -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Globalization;
using System.Linq;
using System.Runtime.InteropServices;
using System.Text;

namespace AgentBoardSampler {
  public static class Machine {
    [DllImport("ntdll.dll")] static extern int NtQuerySystemInformation(int kind, IntPtr buffer, int size, out int needed);
    [DllImport("kernel32.dll")] static extern bool GetSystemTimes(out long idle, out long kernel, out long user);
    [DllImport("kernel32.dll")] static extern bool GetProcessTimes(IntPtr process, out long created, out long ended, out long kernel, out long user);
    [DllImport("kernel32.dll")] static extern bool GetProcessIoCounters(IntPtr process, [Out] long[] counters);
    [DllImport("kernel32.dll")] static extern int GetCurrentProcessId();
    [DllImport("kernel32.dll")] static extern int GetCurrentThreadId();
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern IntPtr CreateFileW(string name, uint access, uint share, IntPtr security, uint disposition, uint flags, IntPtr template);
    [DllImport("kernel32.dll")] static extern bool DeviceIoControl(IntPtr handle, uint code, IntPtr input, int inputSize, byte[] output, int outputSize, out int returned, IntPtr overlapped);

    // Where each field is, in bytes: SYSTEM_PROCESS_INFORMATION and the SYSTEM_THREAD_INFORMATION rows after it, 64-bit Windows.
    const int ThreadCount = 4, Created = 32, UserTime = 40, KernelTime = 48, NameLength = 56, NamePointer = 64, ProcessId = 80,
      ReadOps = 208, WriteOps = 216, OtherOps = 224, ReadBytes = 232, WriteBytes = 240, FirstThread = 256,
      ThreadSize = 80, ThreadCreated = 16, ThreadProcess = 40, ThreadId = 48, ThreadState = 68, WaitReason = 72;
    const uint DiskPerformance = 0x70020;

    // KTHREAD_STATE and KWAIT_REASON, as in the Windows driver kit's wdm.h.
    enum State { Initialized, Ready, Running, Standby, Terminated, Waiting, Transition, DeferredReady, GateWait, WaitingForProcessInSwap }
    enum Wait {
      Executive, FreePage, PageIn, PoolAllocation, DelayExecution, Suspended, UserRequest, WrExecutive, WrFreePage, WrPageIn, WrPoolAllocation,
      WrDelayExecution, WrSuspended, WrUserRequest, WrEventPair, WrQueue, WrLpcReceive, WrLpcReply, WrVirtualMemory, WrPageOut, WrRendezvous,
      WrKeyedEvent, WrTerminated, WrProcessInSwap, WrCpuRateControl, WrCalloutStack, WrKernel, WrResource, WrPushLock, WrMutex, WrQuantumEnd,
      WrDispatchInt, WrPreempted, WrYieldExecution, WrFastMutex, WrGuardedMutex, WrRundown, WrAlertByThreadId, WrDeferredPreempt, WrPhysicalFault
    }

    class Totals { public string Name, Threads; public long Id, Created, Cpu, Read, Written, Operations; }
    class Disk { public int Number; public IntPtr Handle; public long[] Before; }

    // The list is read into this array, which never moves: a name is a pointer into it. Every read of it is checked against its end.
    static byte[] data = new byte[0];
    static GCHandle pin = GCHandle.Alloc(data, GCHandleType.Pinned);
    static List<Disk> disks;
    static Dictionary<long, Totals> processesBefore;
    static long[] systemBefore;
    static readonly string ownName = Process.GetCurrentProcess().ProcessName;
    static readonly Stopwatch clock = Stopwatch.StartNew();
    static double beforeMs = -1;

    static long Long(int at) { return BitConverter.ToInt64(data, at); }
    static int Int(int at) { return BitConverter.ToInt32(data, at); }
    static string Text(string value) { return "\"" + value.Replace("\\", "\\\\").Replace("\"", "\\\"") + "\""; }

    // This process's own counts, from documented calls.
    static Totals ReadOwn() {
      long created, ended, kernel, user;
      var io = new long[6];
      if (!GetProcessTimes(new IntPtr(-1), out created, out ended, out kernel, out user) || !GetProcessIoCounters(new IntPtr(-1), io)) throw new InvalidOperationException("own counts");
      return new Totals { Created = created, Cpu = kernel + user, Operations = io[0] + io[1] + io[2], Read = io[3], Written = io[4] };
    }

    static Dictionary<long, Totals> ReadProcesses() {
      if (IntPtr.Size != 8) throw new NotSupportedException("64-bit only");
      int needed, status;
      var low = ReadOwn();
      while ((status = NtQuerySystemInformation(5, pin.AddrOfPinnedObject(), data.Length, out needed)) == unchecked((int)0xC0000004)) {
        pin.Free();
        data = new byte[needed + (256 << 10)];
        pin = GCHandle.Alloc(data, GCHandleType.Pinned);
      }
      if (status != 0) throw new InvalidOperationException("process list");
      var high = ReadOwn();
      var all = new Dictionary<long, Totals>();
      bool same = false;
      for (int at = 0, next = -1; next != 0; at += next) {
        next = Int(at);
        if (next < 0) throw new InvalidOperationException("layout");
        var one = new Totals { Id = Long(at + ProcessId), Created = Long(at + Created), Cpu = Long(at + UserTime) + Long(at + KernelTime),
          Operations = Long(at + ReadOps) + Long(at + WriteOps) + Long(at + OtherOps), Read = Long(at + ReadBytes), Written = Long(at + WriteBytes) };
        // Process 0 is the idle time, not a process.
        if (one.Id == 0) continue;
        int length = BitConverter.ToUInt16(data, at + NameLength);
        one.Name = length == 0 ? "" : Encoding.Unicode.GetString(data, (int)(Long(at + NamePointer) - pin.AddrOfPinnedObject().ToInt64()), length);
        if (one.Name.EndsWith(".exe", StringComparison.OrdinalIgnoreCase)) one.Name = one.Name.Substring(0, one.Name.Length - 4);
        if (one.Name == "claude") one.Threads = ReadThreads(at, one.Id, 0);
        if (one.Id == GetCurrentProcessId()) {
          // The name must read right, or no process would be a claude process. Counts only grow, so this row must lie between
          // the two documented readings; and the thread that asked was running.
          same = string.Equals(one.Name, ownName, StringComparison.OrdinalIgnoreCase) && one.Created == low.Created && low.Cpu <= one.Cpu && one.Cpu <= high.Cpu && low.Operations <= one.Operations && one.Operations <= high.Operations
            && low.Read <= one.Read && one.Read <= high.Read && low.Written <= one.Written && one.Written <= high.Written;
          ReadThreads(at, one.Id, GetCurrentThreadId());
        }
        all[one.Id] = one;
      }
      if (!same) throw new InvalidOperationException("layout");
      return all;
    }

    // What the first-made thread does, and how many threads do each thing: a wait reason, or a state that is not a wait.
    static string ReadThreads(int process, long id, long running) {
      var counts = new SortedDictionary<string, int>(StringComparer.Ordinal);
      string main = "";
      long first = long.MaxValue;
      bool found = running == 0;
      for (int i = 0, at = process + FirstThread; i < Int(process + ThreadCount); i++, at += ThreadSize) {
        var state = (State)Int(at + ThreadState);
        if (Long(at + ThreadProcess) != id) throw new InvalidOperationException("layout");
        if (Long(at + ThreadId) == running && state == State.Running) found = true;
        var what = state == State.Waiting ? ((Wait)Int(at + WaitReason)).ToString() : state.ToString();
        counts[what] = counts.ContainsKey(what) ? counts[what] + 1 : 1;
        if (Long(at + ThreadCreated) < first) { first = Long(at + ThreadCreated); main = what; }
      }
      if (!found) throw new InvalidOperationException("layout");
      return ",\"main\":" + Text(main) + ",\"threads\":{" + string.Join(",", counts.Select(one => Text(one.Key) + ":" + one.Value)) + "}";
    }

    static string SystemPart() {
      var was = systemBefore;
      systemBefore = null;
      long idle, kernel, user;
      if (!GetSystemTimes(out idle, out kernel, out user)) return null;
      // Kernel time includes idle time.
      systemBefore = new[] { kernel + user - idle, idle };
      return was == null ? null : "\"busyMs\":" + (systemBefore[0] - was[0]) / 10000 + ",\"idleMs\":" + (systemBefore[1] - was[1]) / 10000;
    }

    // DISK_PERFORMANCE of each physical disk. The handles ask for no access and stay open.
    static string DiskPart(double ms) {
      if (disks == null) {
        disks = new List<Disk>();
        for (int i = 0; i < 8; i++) {
          var handle = CreateFileW(@"\\.\PhysicalDrive" + i, 0, 3, IntPtr.Zero, 3, 0, IntPtr.Zero);
          // Error 2 is no such disk. One that is there but cannot be opened stays in the list, and every read of it is unknown.
          if (handle != new IntPtr(-1) || Marshal.GetLastWin32Error() != 2) disks.Add(new Disk { Number = i, Handle = handle });
        }
      }
      var rows = new List<string>();
      var one = new byte[88];
      foreach (var disk in disks) {
        var was = disk.Before;
        int returned;
        bool known = DeviceIoControl(disk.Handle, DiskPerformance, IntPtr.Zero, 0, one, one.Length, out returned, IntPtr.Zero) && returned == one.Length;
        disk.Before = known ? new[] { BitConverter.ToInt64(one, 0), BitConverter.ToInt64(one, 8), BitConverter.ToInt64(one, 32) } : null;
        string part = ",\"busyPct\":null,\"readKB\":null,\"writeKB\":null}";
        if (known && was != null) {
          long busyPct = (long)(100 - (disk.Before[2] - was[2]) / 100 / ms);
          part = ",\"busyPct\":" + Math.Max(0, Math.Min(100, busyPct)) + ",\"readKB\":" + (disk.Before[0] - was[0]) / 1024 + ",\"writeKB\":" + (disk.Before[1] - was[1]) / 1024 + "}";
        }
        rows.Add("{\"id\":" + disk.Number + ",\"queue\":" + (known ? BitConverter.ToInt32(one, 48).ToString() : "null") + part);
      }
      return rows.Count == 0 ? null : "\"disks\":[" + string.Join(",", rows) + "]";
    }

    static string ProcessPart() {
      var before = processesBefore;
      processesBefore = null;
      processesBefore = ReadProcesses();
      if (before == null) return null;
      var gains = new List<Totals>();
      foreach (var one in processesBefore.Values) {
        Totals was;
        if (!before.TryGetValue(one.Id, out was) || was.Created != one.Created) was = new Totals();
        gains.Add(new Totals { Name = one.Name, Id = one.Id, Threads = one.Threads, Cpu = one.Cpu - was.Cpu, Read = one.Read - was.Read, Written = one.Written - was.Written, Operations = one.Operations - was.Operations });
      }
      var claude = gains.Where(one => one.Name == "claude").ToList();
      // Every claude process, then the three others that used the most CPU and the three that moved the most bytes.
      var others = gains.Where(one => one.Name != "claude").ToList();
      var shown = claude.Concat(others.Where(one => one.Cpu > 0).OrderByDescending(one => one.Cpu).Take(3)
        .Union(others.Where(one => one.Read + one.Written > 0).OrderByDescending(one => one.Read + one.Written).Take(3)));
      return "\"claude\":" + claude.Count + ",\"claudeCpuMs\":" + claude.Sum(one => one.Cpu) / 10000
        + ",\"processes\":[" + string.Join(",", shown.Select(one => "{\"name\":" + Text(one.Name) + ",\"id\":" + one.Id + ",\"cpuMs\":" + one.Cpu / 10000
          + ",\"readKB\":" + one.Read / 1024 + ",\"writeKB\":" + one.Written / 1024 + ",\"ops\":" + one.Operations + one.Threads + "}")) + "]";
    }

    // A part that cannot be read, or has no reading before it to count from, is unknown and leaves the other parts as they are.
    static string Known(Func<string> part, string unknown) {
      try { return part() ?? unknown; } catch (Exception) { return unknown; }
    }

    // One line for the time since the last call, or null when there was none. The counters are in units of 100 ns.
    public static string Sample() {
      double started = clock.Elapsed.TotalMilliseconds, ms = Math.Max(1, started - beforeMs);
      bool first = beforeMs < 0;
      beforeMs = started;
      var at = DateTime.UtcNow;
      string parts = Known(SystemPart, "\"busyMs\":null,\"idleMs\":null") + "," + Known(() => DiskPart(ms), "\"disks\":null")
        + "," + Known(ProcessPart, "\"claude\":null,\"claudeCpuMs\":null,\"processes\":null");
      return first ? null : "{\"at\":\"" + at.ToString("yyyy-MM-ddTHH:mm:ss.fffZ", CultureInfo.InvariantCulture) + "\",\"ms\":" + (long)ms + "," + parts
        + ",\"readMs\":" + (clock.Elapsed.TotalMilliseconds - started).ToString("0.0", CultureInfo.InvariantCulture) + "}";
    }
  }
}
'@
    [void][AgentBoardSampler.Machine]::Sample()
    $canSample = $true
  } catch { $state.samplesError = $_.FullyQualifiedErrorId }
  function Add-Sample {
    if (-not $canSample) { return }
    # The error's id names the kind of error, and no path.
    try { $samples.Add([AgentBoardSampler.Machine]::Sample()); $state.samples++ } catch { $state.samplesError = $_.FullyQualifiedErrorId }
  }
  # One loop per folder, and it alone writes `samples.jsonl`. After an outside change no later sample is spoiled, and
  # `stop` says what is missing. The file is opened where the last complete write ended, held in $complete:
  # - as long as that: the samples go at its end;
  # - longer: a write failed part-way. Its samples are still in $samples, and half a line would spoil the next one, so
  #   what it left is cut off;
  # - shorter, or gone: it was changed from outside. What is left stays, and the samples go at its real end. A line cut
  #   in two is ended first (a cut right at a line's end then leaves an empty line, which stop counts as unreadable).
  $complete = @{ bytes = -1 }
  function Open-SampleFile {
    $file = New-Object System.IO.FileStream $sampleFile, 'OpenOrCreate', 'Write', 'Read'
    try {
      if ($complete.bytes -lt 0) { $complete.bytes = $file.Length }
      elseif ($file.Length -lt $complete.bytes) {
        # Set before the write, so a write that fails here is cut back to the real end and this is done again.
        $complete.bytes = $file.Length + $(if ($file.Length -gt 0) { 1 } else { 0 })
        if ($file.Length -gt 0) { [void]$file.Seek(0, 'End'); $file.WriteByte(10); $file.Flush() }
      }
      $file.SetLength($complete.bytes)
      [void]$file.Seek(0, 'End')
      return $file
    } catch { $file.Dispose(); throw }
  }
  # Samples wait in memory and go to the file when alive.json does, so a slow disk holds up no sample in between.
  function Write-Samples {
    if (-not $samples.Count) { return }
    try {
      $lines = $noBom.GetBytes(($samples -join "`n") + "`n")
      $file = Open-SampleFile
      try { $file.Write($lines, 0, $lines.Length); $file.Flush() } finally { $file.Dispose() }
      $state.samplesSaved += $samples.Count
      $complete.bytes += $lines.Length
      $samples.Clear()
    } catch {
      # Cut off at once too, as this may be the last write.
      try { (Open-SampleFile).Dispose() } catch { }
    }
  }
  $cores = [Environment]::ProcessorCount
  $clock = [System.Diagnostics.Stopwatch]::StartNew()
  $snapshot = Get-CpuSnapshot
  $snapshotAt = $clock.ElapsedMilliseconds
  # The three readings a gap is measured between, taken together at each end.
  $last = $clock.ElapsedMilliseconds; $lastWall = [DateTime]::UtcNow; $system = Get-SystemTimes
  $aliveAt = $last
  $sampledAt = $last
  while (-not (Test-Path -LiteralPath $stopFile)) {
    Start-Sleep -Milliseconds $TickMs
    $now = $clock.ElapsedMilliseconds; $wallNow = [DateTime]::UtcNow; $systemNow = Get-SystemTimes
    $elapsed = $now - $last
    $isGap = $elapsed -gt $GapMs
    $state.ticks++
    # Before the slow reads of a gap, so they are not in its sample. Its own few milliseconds count in the
    # next tick's time, as the periodic snapshot's do.
    if (($now - $sampledAt) -ge $SampleMs) {
      Add-Sample
      $sampledAt = $now
    }
    try {
      if ($isGap) {
        $state.gaps++
        if ($elapsed -gt $state.maxGapMs) { $state.maxGapMs = [int]$elapsed }
        $busyMs = $null; $idleMs = $null
        if ($null -ne $system -and $null -ne $systemNow) {
          $busyMs = [int]($systemNow.busy - $system.busy)
          $idleMs = [int]($systemNow.idle - $system.idle)
        }
        $fresh = Get-CpuSnapshot
        $gain = Get-CpuGain $snapshot $fresh
        $freeMb = $null
        # A read that fails, even without stopping, stays unknown: 0 would read as no free memory.
        try {
          $os = Get-CimInstance Win32_OperatingSystem -Property FreePhysicalMemory -ErrorAction Stop
          if ($null -ne $os -and $null -ne $os.FreePhysicalMemory) { $freeMb = [int]($os.FreePhysicalMemory / 1024) }
        } catch { }
        $queue = $null
        try { $queue = [math]::Round((Get-Counter '\PhysicalDisk(_Total)\Current Disk Queue Length' -MaxSamples 1 -ErrorAction Stop).CounterSamples[0].CookedValue, 2) } catch { }
        $record = [ordered]@{
          at = $wallNow.ToString('o')
          gapMs = [int]$elapsed
          wallMs = [int]($wallNow - $lastWall).TotalMilliseconds
          systemBusyMs = $busyMs
          systemIdleMs = $idleMs
          cores = $cores
          readMs = [int]($clock.ElapsedMilliseconds - $now)
          sinceSnapshotMs = [int]($now - $snapshotAt)
          top = $gain.top
          totalCpuMs = $gain.total
          freeMemoryMB = $freeMb
          diskQueue = $queue
        }
        $snapshot = $fresh
        $snapshotAt = $clock.ElapsedMilliseconds
        [System.IO.File]::AppendAllText($gapFile, ($record | ConvertTo-Json -Compress -Depth 4) + "`n", $noBom)
        $state.saved++
      } elseif (($now - $snapshotAt) -ge $SnapshotMs) {
        $snapshot = Get-CpuSnapshot
        if ($SnapshotDelayMs -gt 0) { Start-Sleep -Milliseconds $SnapshotDelayMs }
        $snapshotAt = $clock.ElapsedMilliseconds
      }
    } catch { }
    if ($state.ticks -eq 1 -or ($now - $aliveAt) -ge 10000) {
      Write-Samples
      Write-Alive
      $aliveAt = $now
    }
    if ($isGap) {
      # After a gap the next one is measured from here, so this tick's own reads (the first
      # Get-Counter can take over a second) are never counted as part of a gap.
      $last = $clock.ElapsedMilliseconds; $lastWall = [DateTime]::UtcNow; $system = Get-SystemTimes
    } else {
      # After any other tick it is measured from this wake-up, so a pause during the periodic
      # snapshot counts in the next gap.
      $last = $now; $lastWall = $wallNow; $system = $systemNow
    }
  }
  Add-Sample
  Write-Samples
  $state.ended = $true
  Write-Alive
  exit 0
}

# stop
function Read-Alive {
  try { return (Get-Content -LiteralPath $aliveFile -Raw -ErrorAction Stop | ConvertFrom-Json -ErrorAction Stop) } catch { return $null }
}
if (-not (Test-Path -LiteralPath $Dir -PathType Container)) {
  Write-Output 'windows sampler: no record (the sampler did not start)'
  exit 0
}
$alive = $null
try {
  Set-Content -LiteralPath (Join-Path $Dir 'stop') -Value 'stop' -Encoding ascii
  # The loop writes alive.json with ended on its way out. It is never ended from here: whatever is
  # left when the job finishes, the runner ends.
  for ($waited = 0; $waited -lt 3000; $waited += 100) {
    $alive = Read-Alive
    if ($alive -and $alive.ended) { break }
    Start-Sleep -Milliseconds 100
  }
} catch { }

$records = @()
$unreadable = 0
if (Test-Path -LiteralPath $gapFile -PathType Leaf) {
  # Each line is kept as written: PowerShell 7 would turn `at` into a local date when read.
  $index = 0
  foreach ($line in @(Get-Content -LiteralPath $gapFile -ErrorAction SilentlyContinue)) {
    if (-not "$line".Trim()) { continue }
    try { $records += [pscustomobject]@{ gap = ($line | ConvertFrom-Json -ErrorAction Stop); line = "$line"; index = $index++ } } catch { $unreadable++ }
  }
}
if ($alive) {
  $summary = "windows sampler: $($alive.ticks) ticks, $($alive.gaps) gaps over $($alive.gapMs) ms"
  if (-not $alive.ended) { $summary += ', the loop had not ended after 3 s' }
  if ($alive.gaps -gt $alive.saved) { $summary += ", $($alive.gaps - $alive.saved) not saved (the record is incomplete)" }
} else {
  $summary = "windows sampler: ? ticks, $($records.Count + $unreadable) gaps over $GapMs ms, no readable alive.json"
}
if ($unreadable) { $summary += ", $unreadable unreadable lines in gaps.jsonl" }
Write-Output $summary

# The largest 20 gaps, in the order they were written. accounted = (busy + idle) / (gap x cores): the share of the
# gap the system's CPU counters moved through. No rule reads it yet (#1249).
$shown = @($records | Sort-Object { [int]$_.gap.gapMs } -Descending | Select-Object -First 20 | Sort-Object index)
foreach ($r in $shown) {
  $g = $r.gap
  $accounted = 'unknown'
  try {
    if ($null -ne $g.systemBusyMs -and $null -ne $g.systemIdleMs -and [int]$g.gapMs -gt 0 -and [int]$g.cores -gt 0) {
      $accounted = [math]::Round(([double]$g.systemBusyMs + [double]$g.systemIdleMs) / ([double]$g.gapMs * [double]$g.cores), 2)
    }
  } catch { }
  Write-Output "gap $($g.gapMs) ms, accounted $($accounted): $($r.line)"
}
if ($records.Count -gt 20) { Write-Output "$($records.Count - 20) smaller gaps not shown" }

# The samples (#1786). Each line is kept as written, like the gaps' lines.
$samples = @()
$unreadable = 0
if (Test-Path -LiteralPath $sampleFile -PathType Leaf) {
  $samples = @(foreach ($line in @(Get-Content -LiteralPath $sampleFile -Encoding UTF8 -ErrorAction SilentlyContinue)) {
    try {
      $one = $line | ConvertFrom-Json -ErrorAction Stop
      if ($line -notmatch '"at":"(\d{4}-\d\d-\d\dT\d\d:\d\d):(\d\d)[^"]*"') { throw 'no time' }
      # The longest queue and the busiest share among the disks that have both. A ? after them says that another disk has not.
      $queue = $null; $busy = $null; $mark = ''
      foreach ($disk in @($one.disks)) {
        if ($null -eq $disk.queue -or $null -eq $disk.busyPct) { $mark = '?'; continue }
        if ($null -eq $queue -or $disk.queue -gt $queue) { $queue = $disk.queue }
        if ($null -eq $busy -or $disk.busyPct -gt $busy) { $busy = $disk.busyPct }
      }
      [pscustomobject]@{ line = $line; at = $Matches[0].Substring(6, $Matches[0].Length - 7); minute = $Matches[1]; second = [int]$Matches[2]
        ms = [double]$one.ms; readMs = [double]$one.readMs; cpuMs = [double]$one.claudeCpuMs
        pair = $null -ne $one.claude -and $one.claude -ge 2; unknown = $null -eq $one.claude
        disk = $(if ($null -eq $queue) { '?' } else { "$queue/$busy$mark" }) }
    } catch { $unreadable++ }
  })
}
# Everything that says the record is not whole. A loop that came to its end took at least one sample, and where it did
# not the first line says so, so `none` is never the whole answer.
$notes = ''
if ($alive -and $alive.samplesError) { $notes += ", sampling failed ($($alive.samplesError))" }
if ($alive -and $alive.samples -gt $alive.samplesSaved) { $notes += ", $($alive.samples - $alive.samplesSaved) not saved (the record is incomplete)" }
if ($unreadable) { $notes += ", $unreadable unreadable lines in samples.jsonl" }
if ($alive -and $alive.samplesSaved -gt $samples.Count + $unreadable) { $notes += ", $($alive.samplesSaved - $samples.Count - $unreadable) saved ones not found in samples.jsonl" }
if (-not $samples.Count) {
  Write-Output "windows samples: none$notes"
  exit 0
}
$reads = @($samples | ForEach-Object { $_.readMs } | Sort-Object)
$summary = "windows samples: $($samples.Count), read in $($reads[[int][math]::Floor($reads.Count / 2)]) ms (median), $($reads[-1]) ms at most$notes"
$unknown = @($samples | Where-Object { $_.unknown }).Count
if ($unknown) { $summary += ", the claude processes unknown in $unknown of them" }
if (-not @($samples | Where-Object { $_.pair -or $_.unknown }).Count) {
  Write-Output "$summary; two claude processes never ran at once, so none is shown"
  exit 0
}
Write-Output $summary
function Get-CpuShare($cpuMs, $ms) { return 100 * $cpuMs / [math]::Max(1, $ms) }
function Format-Share($share) { return [math]::Round($share, [MidpointRounding]::AwayFromZero) }

# Three samples in a row with two claude processes or more, the least CPU of those processes first. No limit says what a
# silence is: the times say whether a stretch is the one in a test's own `#1786 pane timing` line.
$stretches = @(for ($i = 0; $i + 2 -lt $samples.Count; $i++) {
  $three = $samples[$i..($i + 2)]
  if (@($three | Where-Object { $_.pair }).Count -eq 3) {
    [pscustomobject]@{ first = $i; share = Get-CpuShare ($three | Measure-Object cpuMs -Sum).Sum ($three | Measure-Object ms -Sum).Sum }
  }
})
$printed = @()
foreach ($stretch in @($stretches | Sort-Object share, first)) {
  # With the two samples before and after. A stretch that would print a sample again is left out.
  $from = [math]::Max(0, $stretch.first - 2)
  $to = [math]::Min($samples.Count - 1, $stretch.first + 4)
  if (@($printed | Where-Object { $from -le $_.to -and $to -ge $_.from }).Count) { continue }
  $printed += [pscustomobject]@{ from = $from; to = $to }
  Write-Output "quiet stretch: claude processes at $(Format-Share $stretch.share)% of one core, samples $($samples[$stretch.first].at) to $($samples[$stretch.first + 2].at)"
  # A name that is not ASCII is printed with JSON's escapes, as the log's encoding may not be UTF-8.
  foreach ($one in $samples[$from..$to]) { Write-Output "sample $([regex]::Replace($one.line, '[^\x00-\x7f]', { '\u{0:x4}' -f [int]$args[0].Value[0] }))" }
  if ($printed.Count -eq 3) { break }
}

# The same share, and the disks, for every second: the stall may be in none of the three stretches.
foreach ($minute in @($samples | Group-Object minute)) {
  if (-not @($minute.Group | Where-Object { $_.pair -or $_.unknown }).Count) { continue }
  $cpu = @('.') * 60
  $disk = @('.') * 60
  foreach ($second in @($minute.Group | Group-Object second)) {
    # The loop's last sample can end in the same second as the one before. The entry in both lines is of one sample: one
    # with two claude processes if there is one, and the longest of those.
    $one = $second.Group | Sort-Object pair, unknown, ms -Descending | Select-Object -First 1
    if ($one.pair) { $cpu[$one.second] = Format-Share (Get-CpuShare $one.cpuMs $one.ms) } elseif ($one.unknown) { $cpu[$one.second] = '?' }
    $disk[$one.second] = $one.disk
  }
  $by = 'by the second a sample ended in, :00 to :59 (? is unknown'
  Write-Output "claude CPU $($minute.Name)Z, % of one core $by, . is no sample of two processes): $($cpu -join ' ')"
  Write-Output "disk $($minute.Name)Z, longest queue/busiest % $by, ? after the numbers is another disk unknown, . is no sample): $($disk -join ' ')"
}
exit 0
