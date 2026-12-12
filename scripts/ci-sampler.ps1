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
# which those used the least CPU.
#
#   ci-sampler.ps1 start <dir>   start the loop in the background and return at once
#   ci-sampler.ps1 run <dir> [-TickMs 250] [-GapMs 1000] [-SnapshotMs 2000] [-SampleMs 1000]   the loop itself
#   ci-sampler.ps1 stop <dir>    ask the loop to stop and wait up to 3 s (it never ends it), then
#                                print a summary, at most 20 gap lines, and at most 21 samples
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
  $state = [ordered]@{ ticks = 0; gaps = 0; saved = 0; gapMs = $GapMs; maxGapMs = 0; ended = $false }
  function Write-Alive {
    try { [System.IO.File]::WriteAllText($aliveFile, ($state | ConvertTo-Json -Compress) + "`n", $noBom) } catch { }
  }
  # One sample is two direct reads and no new process: one call lists every process with its CPU time,
  # bytes and threads, one per disk gives its queue and idle time. A few milliseconds in all, where
  # Get-Counter or Get-CimInstance takes hundreds. The first call only sets where the next one counts from.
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

namespace AgentBoardSampler {
  public static class Machine {
    [DllImport("ntdll.dll")] static extern int NtQuerySystemInformation(int kind, IntPtr buffer, int size, out int needed);
    [DllImport("kernel32.dll")] static extern bool GetSystemTimes(out long idle, out long kernel, out long user);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] static extern IntPtr CreateFileW(string name, uint access, uint share, IntPtr security, uint disposition, uint flags, IntPtr template);
    [DllImport("kernel32.dll")] static extern bool DeviceIoControl(IntPtr handle, uint code, IntPtr input, int inputSize, byte[] output, int outputSize, out int returned, IntPtr overlapped);

    // KTHREAD_STATE and KWAIT_REASON, as in the Windows driver kit's wdm.h.
    enum State { Initialized, Ready, Running, Standby, Terminated, Waiting, Transition, DeferredReady, GateWait, WaitingForProcessInSwap }
    enum Wait {
      Executive, FreePage, PageIn, PoolAllocation, DelayExecution, Suspended, UserRequest, WrExecutive, WrFreePage, WrPageIn, WrPoolAllocation,
      WrDelayExecution, WrSuspended, WrUserRequest, WrEventPair, WrQueue, WrLpcReceive, WrLpcReply, WrVirtualMemory, WrPageOut, WrRendezvous,
      WrKeyedEvent, WrTerminated, WrProcessInSwap, WrCpuRateControl, WrCalloutStack, WrKernel, WrResource, WrPushLock, WrMutex, WrQuantumEnd,
      WrDispatchInt, WrPreempted, WrYieldExecution, WrFastMutex, WrGuardedMutex, WrRundown, WrAlertByThreadId, WrDeferredPreempt, WrPhysicalFault
    }

    class Totals { public string Name; public long Id, Created, Cpu, Read, Written, Operations; public string Threads; }
    class Disk { public int Number; public IntPtr Handle; public long Read, Written, Idle; }

    static IntPtr buffer = IntPtr.Zero;
    static int bufferSize = 0;
    static List<Disk> disks;
    static Dictionary<long, Totals> before;
    static long beforeBusy, beforeIdle;
    static readonly Stopwatch clock = Stopwatch.StartNew();
    static double beforeMs;

    // SYSTEM_PROCESS_INFORMATION and its SYSTEM_THREAD_INFORMATION rows, 64-bit Windows.
    static Dictionary<long, Totals> ReadProcesses() {
      if (IntPtr.Size != 8) throw new NotSupportedException("64-bit only");
      int needed, status;
      while ((status = NtQuerySystemInformation(5, buffer, bufferSize, out needed)) == unchecked((int)0xC0000004)) {
        if (buffer != IntPtr.Zero) Marshal.FreeHGlobal(buffer);
        buffer = IntPtr.Zero;
        bufferSize = needed + (256 << 10);
        buffer = Marshal.AllocHGlobal(bufferSize);
      }
      if (status != 0) throw new InvalidOperationException("the process list could not be read");
      var all = new Dictionary<long, Totals>();
      for (var row = buffer; ; row = new IntPtr(row.ToInt64() + Marshal.ReadInt32(row))) {
        var one = new Totals { Id = Marshal.ReadInt64(row, 80), Created = Marshal.ReadInt64(row, 32) };
        // Process 0 is the idle time, not a process.
        if (one.Id != 0) {
          one.Name = Marshal.PtrToStringUni(Marshal.ReadIntPtr(row, 64), Marshal.ReadInt16(row, 56) / 2) ?? "";
          if (one.Name.EndsWith(".exe", StringComparison.OrdinalIgnoreCase)) one.Name = one.Name.Substring(0, one.Name.Length - 4);
          one.Cpu = Marshal.ReadInt64(row, 40) + Marshal.ReadInt64(row, 48);
          one.Operations = Marshal.ReadInt64(row, 208) + Marshal.ReadInt64(row, 216) + Marshal.ReadInt64(row, 224);
          one.Read = Marshal.ReadInt64(row, 232);
          one.Written = Marshal.ReadInt64(row, 240);
          if (one.Name == "claude") one.Threads = ReadThreads(row);
          all[one.Id] = one;
        }
        if (Marshal.ReadInt32(row) == 0) return all;
      }
    }

    // What the first-made thread does, and how many threads do each thing: a wait reason, or a state that is not a wait.
    static string ReadThreads(IntPtr row) {
      var counts = new SortedDictionary<string, int>(StringComparer.Ordinal);
      string main = "";
      long first = long.MaxValue;
      for (int i = 0; i < Marshal.ReadInt32(row, 4); i++) {
        int at = 256 + 80 * i;
        var state = (State)Marshal.ReadInt32(row, at + 68);
        var what = state == State.Waiting ? ((Wait)Marshal.ReadInt32(row, at + 72)).ToString() : state.ToString();
        counts[what] = counts.ContainsKey(what) ? counts[what] + 1 : 1;
        long created = Marshal.ReadInt64(row, at + 16);
        if (created < first) { first = created; main = what; }
      }
      return ",\"main\":" + Text(main) + ",\"threads\":{" + string.Join(",", counts.Select(one => Text(one.Key) + ":" + one.Value)) + "}";
    }

    static string Text(string value) { return "\"" + value.Replace("\\", "\\\\").Replace("\"", "\\\"") + "\""; }

    // DISK_PERFORMANCE of each physical disk since the last call. The handles ask for no access and stay open.
    static string ReadDisks(double ms) {
      if (disks == null) {
        disks = new List<Disk>();
        for (int i = 0; i < 8; i++) {
          var handle = CreateFileW(@"\\.\PhysicalDrive" + i, 0, 3, IntPtr.Zero, 3, 0, IntPtr.Zero);
          if (handle != new IntPtr(-1)) disks.Add(new Disk { Number = i, Handle = handle });
        }
      }
      var rows = new List<string>();
      var data = new byte[88];
      int returned;
      foreach (var disk in disks) {
        if (!DeviceIoControl(disk.Handle, 0x70020, IntPtr.Zero, 0, data, data.Length, out returned, IntPtr.Zero)) continue;
        long read = BitConverter.ToInt64(data, 0), written = BitConverter.ToInt64(data, 8), idle = BitConverter.ToInt64(data, 32);
        long busyPct = (long)(100 - (idle - disk.Idle) / 100 / ms);
        rows.Add("{\"id\":" + disk.Number + ",\"queue\":" + BitConverter.ToInt32(data, 48) + ",\"busyPct\":" + Math.Max(0, Math.Min(100, busyPct))
          + ",\"readKB\":" + (read - disk.Read) / 1024 + ",\"writeKB\":" + (written - disk.Written) / 1024 + "}");
        disk.Read = read; disk.Written = written; disk.Idle = idle;
      }
      return string.Join(",", rows);
    }

    // One line for the time since the last call, or null when there was none. Times are in ms, from counters of 100 ns.
    public static string Sample() {
      double started = clock.Elapsed.TotalMilliseconds;
      long idle, kernel, user;
      if (!GetSystemTimes(out idle, out kernel, out user)) throw new InvalidOperationException("the system times could not be read");
      long busy = kernel + user - idle;
      var at = DateTime.UtcNow;
      double ms = Math.Max(1, started - beforeMs);
      var diskRows = ReadDisks(ms);
      var processes = ReadProcesses();
      string line = null;
      if (before != null) {
        var gains = new List<Totals>();
        foreach (var one in processes.Values) {
          Totals was;
          if (!before.TryGetValue(one.Id, out was) || was.Created != one.Created) was = new Totals();
          gains.Add(new Totals { Name = one.Name, Id = one.Id, Threads = one.Threads, Cpu = one.Cpu - was.Cpu, Read = one.Read - was.Read, Written = one.Written - was.Written, Operations = one.Operations - was.Operations });
        }
        var claude = gains.Where(one => one.Name == "claude").ToList();
        // Every claude process, then the three others that used the most CPU and the three that moved the most bytes.
        var others = gains.Where(one => one.Name != "claude").ToList();
        var shown = claude.Concat(others.Where(one => one.Cpu > 0).OrderByDescending(one => one.Cpu).Take(3)
          .Union(others.Where(one => one.Read + one.Written > 0).OrderByDescending(one => one.Read + one.Written).Take(3)));
        line = "{\"at\":\"" + at.ToString("yyyy-MM-ddTHH:mm:ss.fffZ", CultureInfo.InvariantCulture) + "\",\"ms\":" + (long)ms
          + ",\"busyMs\":" + (busy - beforeBusy) / 10000 + ",\"idleMs\":" + (idle - beforeIdle) / 10000
          + ",\"disks\":[" + diskRows + "],\"claude\":" + claude.Count + ",\"claudeCpuMs\":" + claude.Sum(one => one.Cpu) / 10000
          + ",\"processes\":[" + string.Join(",", shown.Select(one => "{\"name\":" + Text(one.Name) + ",\"id\":" + one.Id + ",\"cpuMs\":" + one.Cpu / 10000
            + ",\"readKB\":" + one.Read / 1024 + ",\"writeKB\":" + one.Written / 1024 + ",\"ops\":" + one.Operations + one.Threads + "}"))
          + "],\"readMs\":" + (clock.Elapsed.TotalMilliseconds - started).ToString("0.0", CultureInfo.InvariantCulture) + "}";
      }
      before = processes; beforeBusy = busy; beforeIdle = idle; beforeMs = started;
      return line;
    }
  }
}
'@
    [void][AgentBoardSampler.Machine]::Sample()
    $canSample = $true
  } catch { }
  function Add-Sample {
    if (-not $canSample) { return }
    try { $samples.Add([AgentBoardSampler.Machine]::Sample()) } catch { }
  }
  # Samples wait in memory and go to the file when alive.json does, so a slow disk holds up no sample in between.
  function Write-Samples {
    if (-not $samples.Count) { return }
    try { [System.IO.File]::AppendAllText($sampleFile, ($samples -join "`n") + "`n", $noBom); $samples.Clear() } catch { }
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
  $samples = @(foreach ($line in @(Get-Content -LiteralPath $sampleFile -ErrorAction SilentlyContinue)) {
    try {
      $one = $line | ConvertFrom-Json -ErrorAction Stop
      if ($line -notmatch '"at":"(\d{4}-\d\d-\d\dT\d\d:\d\d):(\d\d)[^"]*"') { throw 'no time' }
      [pscustomobject]@{ line = $line; at = $Matches[0].Substring(6, $Matches[0].Length - 7); minute = $Matches[1]; second = [int]$Matches[2]
        ms = [double]$one.ms; readMs = [double]$one.readMs; pair = [int]$one.claude -ge 2; cpuMs = [double]$one.claudeCpuMs }
    } catch { $unreadable++ }
  })
}
if (-not $samples.Count) {
  Write-Output 'windows samples: none'
  exit 0
}
$reads = @($samples | ForEach-Object { $_.readMs } | Sort-Object)
$summary = "windows samples: $($samples.Count), read in $($reads[[int][math]::Floor($reads.Count / 2)]) ms (median), $($reads[-1]) ms at most"
if ($unreadable) { $summary += ", $unreadable unreadable lines in samples.jsonl" }
if (-not @($samples | Where-Object { $_.pair }).Count) {
  Write-Output "$summary; two claude processes never ran at once, so none is shown"
  exit 0
}
Write-Output $summary
function Get-CpuShare($cpuMs, $ms) { return [math]::Round(100 * $cpuMs / [math]::Max(1, $ms), [MidpointRounding]::AwayFromZero) }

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
  Write-Output "quiet stretch: claude processes at $($stretch.share)% of one core, samples $($samples[$stretch.first].at) to $($samples[$stretch.first + 2].at)"
  foreach ($one in $samples[$from..$to]) { Write-Output "sample $($one.line)" }
  if ($printed.Count -eq 3) { break }
}

# The same share for every second, so that any other time in the log can be looked up.
foreach ($minute in @($samples | Where-Object { $_.pair } | Group-Object minute)) {
  $seconds = @('.') * 60
  foreach ($one in $minute.Group) { $seconds[$one.second] = Get-CpuShare $one.cpuMs $one.ms }
  Write-Output "claude CPU $($minute.Name)Z, % of one core by the second a sample ended in, :00 to :59 (. is no sample of two processes): $($seconds -join ' ')"
}
exit 0
