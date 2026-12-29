import { execFile } from 'node:child_process'
import { join } from 'node:path'
import { promisify } from 'node:util'

const run = promisify(execFile)
const settingsKey = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings'

function localProxy(address: string | undefined) {
  if (!address) return undefined
  try {
    const url = new URL(address.includes('://') ? address : 'http://' + address)
    if (
      !['http:', 'https:'].includes(url.protocol) ||
      !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
    )
      return undefined
    if (url.username || url.password || url.search || url.hash || url.pathname !== '/')
      return undefined
    return url.origin
  } catch {
    return undefined
  }
}

function bypassList(raw: string) {
  const hosts = new Set(['localhost', '127.0.0.1', '::1'])
  for (const rule of raw
    .split(';')
    .map((s) => s.trim())
    .filter(Boolean)) {
    // NO_PROXY understands IP subnets and domain suffixes, unlike WinINet globs.
    const subnet = /^((?:\d{1,3}\.){1,3})\*$/.exec(rule)
    if (subnet) {
      const octets = subnet[1].slice(0, -1).split('.')
      if (octets.every((n) => Number(n) <= 255))
        hosts.add(
          octets.concat(Array(4 - octets.length).fill('0')).join('.') + '/' + octets.length * 8
        )
    } else if (rule.startsWith('*.')) hosts.add(rule.slice(1))
    else if (rule !== '<local>') hosts.add(rule)
  }
  return [...hosts].join(',')
}

export function localWindowsProxy(registry: string) {
  const settings = new Map<string, string>()
  for (const line of registry.split(/\r?\n/)) {
    const field =
      /^\s*(ProxyEnable|ProxyServer|ProxyOverride|AutoConfigURL)\s+REG_(?:SZ|DWORD)\s+(.*?)\s*$/i.exec(
        line
      )
    if (field) settings.set(field[1].toLowerCase(), field[2])
  }
  if (Number(settings.get('proxyenable')) !== 1 || settings.get('autoconfigurl')) return {}
  const servers = settings.get('proxyserver') ?? ''
  const entries = new Map(
    servers.split(';').map((rule) => rule.trim().split('=', 2) as [string, string])
  )
  const http = localProxy(servers.includes('=') ? entries.get('http') : servers)
  const https = localProxy(servers.includes('=') ? entries.get('https') : servers)
  const env: NodeJS.ProcessEnv = {}
  if (http) env.HTTP_PROXY = http
  if (https) env.HTTPS_PROXY = https
  if (http || https) env.NO_PROXY = bypassList(settings.get('proxyoverride') ?? '')
  return env
}

export async function codexProxyEnv(env: NodeJS.ProcessEnv) {
  if (
    process.platform !== 'win32' ||
    Object.entries(env).some(([k, v]) => /^(?:https?|all)_proxy$/i.test(k) && v)
  )
    return env
  try {
    const reg = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'reg.exe')
    const { stdout } = await run(reg, ['query', settingsKey], {
      windowsHide: true,
      timeout: 2500,
      maxBuffer: 65536
    })
    const additions = localWindowsProxy(stdout)
    if (Object.keys(env).some((k) => k.toLowerCase() === 'no_proxy')) delete additions.NO_PROXY
    return { ...env, ...additions }
  } catch {
    return env
  }
}
