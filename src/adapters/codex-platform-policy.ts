import { execFile } from 'node:child_process'
import { win32 } from 'node:path'
import { DomainError } from './utils.ts'
import { record } from '../harnesses/models.ts'
import { absoluteEntry, pathControlCharacters } from './shared.ts'

type PlatformPolicy = {
  programData?: string
  requirementsPath?: string
  systemDirectory?: string
  macPreferencesUnforced?: true
}
type PolicyToolResult = { code: number; stdout: string; stderr: string }
type PolicyTool = (command: string, args: string[]) => Promise<PolicyToolResult>
type PolicyOptions = { platform?: NodeJS.Platform; env?: NodeJS.ProcessEnv; run?: PolicyTool }

const registryKey = String.raw`SOFTWARE\Policies\OpenAI\Codex`
const valueName = 'RequirementsPath'
// Registry64 avoids the 32-bit process view. Preserve REG_EXPAND_SZ as the
// native OsString without applying PowerShell/environment interpolation.
const readWindowsPolicy = String.raw`
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
$programData = [Environment]::GetFolderPath([Environment+SpecialFolder]::CommonApplicationData, [Environment+SpecialFolderOption]::DoNotVerify)
if (-not $programData) { $programData = 'C:\ProgramData' }
$result = [ordered]@{ programData = $programData }
$base = [Microsoft.Win32.RegistryKey]::OpenBaseKey([Microsoft.Win32.RegistryHive]::LocalMachine, [Microsoft.Win32.RegistryView]::Registry64)
try {
  $key = $base.OpenSubKey('${registryKey}', $false)
  if ($null -ne $key) {
    try {
      $value = $key.GetValue('${valueName}', $null, [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)
      if ($null -ne $value) {
        if ($value -isnot [string]) { throw 'Invalid registry value type' }
        $result.requirementsPath = $value
        $result.requirementsKind = $key.GetValueKind('${valueName}').ToString()
      }
    } finally { $key.Dispose() }
  }
} finally { $base.Dispose() }
$result | ConvertTo-Json -Compress
`

const readMacPolicy = `
ObjC.import('CoreFoundation')
function run() {
  var app = $('com.openai.codex')
  return JSON.stringify(['config_toml_base64','requirements_toml_base64'].map(function(key) {
    var forced = $.CFPreferencesAppValueIsForced($(key), app)
    if (forced !== true && forced !== false && forced !== 1 && forced !== 0) throw Error('Invalid CFPreferences result')
    return Boolean(forced)
  }))
}
`

const runPolicyTool: PolicyTool = (command, args) =>
  new Promise((resolve, reject) => {
    execFile(
      command,
      args,
      { encoding: 'utf8', timeout: 5000, maxBuffer: 64 * 1024, windowsHide: true },
      (error, stdout, stderr) => {
        if (!error) resolve({ code: 0, stdout, stderr })
        else if (typeof error.code === 'number' && !error.killed && !error.signal)
          resolve({ code: error.code, stdout, stderr })
        else reject(error)
      }
    )
  })

function windowsPath(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.isWellFormed() &&
    !pathControlCharacters.test(value) &&
    absoluteEntry(value, 'win32')
  )
}

async function windowsPlatformPolicy(
  env: NodeJS.ProcessEnv,
  run: PolicyTool
): Promise<PlatformPolicy> {
  const systemRoot = env.SystemRoot ?? 'C:\\Windows'
  if (!windowsPath(systemRoot)) throw Error()
  const system32 = win32.join(systemRoot, 'System32')
  const [query, raw] = await Promise.all([
    run(win32.join(system32, 'reg.exe'), [
      'query',
      'HKLM\\' + registryKey,
      '/v',
      valueName,
      '/reg:64'
    ]),
    run(win32.join(system32, 'WindowsPowerShell', 'v1.0', 'powershell.exe'), [
      '-NoLogo',
      '-NoProfile',
      '-NonInteractive',
      '-EncodedCommand',
      Buffer.from(readWindowsPolicy, 'utf16le').toString('base64')
    ])
  ])
  if (raw.code !== 0) throw Error()
  const { programData, requirementsPath, requirementsKind } = record(JSON.parse(raw.stdout.trim()))
  if (!windowsPath(programData)) throw Error()
  // reg.exe also exits 1 for access errors. The Registry64 query proves a key
  // or value is absent and throws on access failures, without parsing locale text.
  if (requirementsPath === undefined && requirementsKind === undefined) {
    if (
      query.code !== 1 ||
      /access (?:is )?denied|拒绝访问/i.test(query.stderr + '\n' + query.stdout)
    )
      throw Error()
    return { programData }
  }
  if (!windowsPath(requirementsPath) || query.code !== 0) throw Error()
  const entry = /^[ \t]+RequirementsPath[ \t]+(REG_SZ|REG_EXPAND_SZ)[ \t]+([^\r\n]*)/im.exec(
    query.stdout
  )
  const expectedKind =
    requirementsKind === 'String'
      ? 'REG_SZ'
      : requirementsKind === 'ExpandString'
        ? 'REG_EXPAND_SZ'
        : undefined
  if (!entry || entry[1] !== expectedKind) throw Error()
  // The console's code page can replace Unicode. Compare lossless ASCII
  // responses as an additional mismatch check and use the native string value.
  if (/^[\x20-\x7e]+$/.test(requirementsPath) && entry[2] !== requirementsPath) throw Error()
  return { programData, requirementsPath }
}

export async function readCodexPlatformPolicy({
  platform = process.platform,
  env = process.env,
  run = runPolicyTool
}: PolicyOptions = {}): Promise<PlatformPolicy> {
  if (platform === 'win32') {
    try {
      return await windowsPlatformPolicy(env, run)
    } catch {
      throw new DomainError('无法安全离线预检 Codex 的 Windows 受管策略，已阻止调用。')
    }
  }
  if (platform === 'darwin') {
    try {
      const result = await run('/usr/bin/osascript', ['-l', 'JavaScript', '-e', readMacPolicy])
      if (result.code !== 0) throw Error()
      const forced: unknown = JSON.parse(result.stdout.trim())
      if (
        !Array.isArray(forced) ||
        forced.length !== 2 ||
        !forced.every((value) => value === false)
      )
        throw Error()
      return { macPreferencesUnforced: true }
    } catch {
      throw new DomainError('无法安全离线预检 Codex 的 macOS MDM 受管策略，已阻止调用。')
    }
  }
  return {}
}

export const codexPlatformPolicy = { read: readCodexPlatformPolicy }
