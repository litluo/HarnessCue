import { spawn } from 'node:child_process'
import { closeSync, openSync, readFileSync, writeFileSync, appendFileSync } from 'node:fs'
import { join } from 'node:path'
import { createInterface } from 'node:readline'

// Windows sandbox fallback: .NET supplies an anonymous stdin pipe to the real server.
// stdout goes directly to a file, including any accidental non-JSON output.
const bridge = `
$ErrorActionPreference='Stop'
$start=[System.Diagnostics.ProcessStartInfo]::new($env:FIXTURE_NODE,('--import ./test/windows-files.mjs src/cli.ts '+$env:FIXTURE_CLI_FLAG))
$start.UseShellExecute=$false
$start.CreateNoWindow=$true
$start.RedirectStandardInput=$true
$child=[System.Diagnostics.Process]::Start($start)
$watcher=[System.IO.FileSystemWatcher]::new($env:FIXTURE_ROOT,'requests')
$count=0
try {
  while (!$child.HasExited) {
    $file=[System.IO.File]::Open($env:FIXTURE_REQUESTS,'Open','Read','ReadWrite')
    $reader=[System.IO.StreamReader]::new($file)
    $lines=$reader.ReadToEnd().Split([char]10)
    $reader.Dispose()
    while ($count -lt ($lines.Length-1)) {
      if ($lines[$count] -eq 'EOF') { $child.StandardInput.Close(); $child.WaitForExit(); exit $child.ExitCode }
      $child.StandardInput.WriteLine($lines[$count])
      $child.StandardInput.Flush()
      $count++
    }
    [void]$watcher.WaitForChanged([System.IO.WatcherChangeTypes]::Changed,250)
  }
} finally { $child.StandardInput.Close(); $watcher.Dispose() }
`

export function host(root: string, onLine: (line: string) => void, readOnly = false) {
  const flags = readOnly ? ['--read-only'] : []
  try {
    const child = spawn(process.execPath, ['src/cli.ts', ...flags], {
      stdio: ['pipe', 'pipe', 'inherit']
    })
    createInterface({ input: child.stdout }).on('line', onLine)
    return {
      child,
      send: (line: string) => child.stdin.write(line + '\n'),
      end: () => child.stdin.end()
    }
  } catch (e) {
    if (process.platform !== 'win32' || (e as NodeJS.ErrnoException).code !== 'EPERM') throw e
  }
  const request = join(root, 'requests'),
    response = join(root, 'responses')
  writeFileSync(request, '')
  const fd = openSync(response, 'w')
  const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', bridge], {
    env: {
      ...process.env,
      FIXTURE_CLI_FLAG: flags.join(' '),
      FIXTURE_NODE: process.execPath,
      FIXTURE_REQUESTS: request
    },
    windowsHide: true,
    stdio: ['ignore', fd, 'inherit']
  })
  closeSync(fd)
  let count = 0
  function drain() {
    const lines = readFileSync(response, 'utf8').split('\n')
    while (count < lines.length - 1) onLine(lines[count++])
  }
  // NTFS can defer change notifications until the writer closes its handle.
  const timer = setInterval(drain, 25)
  child.once('close', () => {
    clearInterval(timer)
    drain()
  })
  const send = (line: string) => appendFileSync(request, line + '\n')
  return { child, send, end: () => send('EOF') }
}
