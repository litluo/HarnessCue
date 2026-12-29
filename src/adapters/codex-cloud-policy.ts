import { parse as parseToml } from 'smol-toml'
import { DomainError } from './utils.ts'
import { record } from '../harnesses/models.ts'
import { pathControlCharacters } from './shared.ts'

type CloudPolicyLayer = { kind: 'managed' | 'requirements'; config: Record<string, unknown> }
const invalidCache = () => new DomainError('无法安全读取或解析 Codex 云策略缓存，已阻止调用。')
const timestamp = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/

function requiredTable(value: unknown) {
  const table = record(value)
  if (table !== value) throw invalidCache()
  return table
}

function exactTable(value: unknown, keys: string[]) {
  const table = requiredTable(value)
  if (Object.keys(table).length !== keys.length || !keys.every((key) => Object.hasOwn(table, key)))
    throw invalidCache()
  return table
}

function isString(value: unknown): value is string {
  return typeof value === 'string' && value.isWellFormed()
}

function isTimestamp(value: unknown): value is string {
  return isString(value) && timestamp.test(value) && Number.isFinite(Date.parse(value))
}

function validatePolicyRow(row: Record<string, unknown>) {
  for (const key of ['sqlite_home', 'log_dir', 'chatgpt_base_url']) {
    if (!Object.hasOwn(row, key)) continue
    const value = row[key]
    if (!isString(value) || !value.trim() || pathControlCharacters.test(value)) throw invalidCache()
  }
  if (Object.hasOwn(row, 'mcp_servers')) {
    for (const entry of Object.values(requiredTable(row.mcp_servers))) {
      const server = requiredTable(entry)
      if (Object.hasOwn(server, 'enabled') && typeof server.enabled !== 'boolean')
        throw invalidCache()
    }
  }
  for (const key of ['features', 'feature_requirements']) {
    if (!Object.hasOwn(row, key)) continue
    const flags = requiredTable(row[key])
    if (
      ['respect_system_proxy', 'system_proxy_fallback'].some(
        (flag) => Object.hasOwn(flags, flag) && typeof flags[flag] !== 'boolean'
      )
    )
      throw invalidCache()
  }
  if (Object.hasOwn(row, 'cloud')) requiredTable(row.cloud)
}

function layerContents(value: unknown): string[] {
  const { enterprise_managed: layers } = exactTable(value, ['enterprise_managed'])
  if (!Array.isArray(layers)) throw invalidCache()
  return layers.map((value) => {
    const { id, name, contents } = exactTable(value, ['id', 'name', 'contents'])
    if (!isString(id) || !isString(name) || !isString(contents)) throw invalidCache()
    return contents
  })
}

function parseLayers(kind: CloudPolicyLayer['kind'], layers: string[]): CloudPolicyLayer[] {
  return layers.map((contents) => {
    let config: Record<string, unknown>
    try {
      config = parseToml(contents)
    } catch {
      throw invalidCache()
    }
    validatePolicyRow(config)
    if (Object.hasOwn(config, 'profiles')) {
      for (const profile of Object.values(requiredTable(config.profiles)))
        validatePolicyRow(requiredTable(profile))
    }
    return { kind, config }
  })
}

export function parseCodexCloudPolicy(source: string, now = Date.now()): CloudPolicyLayer[] {
  let decoded: unknown
  try {
    decoded = JSON.parse(source)
  } catch {
    throw invalidCache()
  }
  const { signature, signed_payload: payload } = exactTable(decoded, [
    'signature',
    'signed_payload'
  ])
  if (!isString(signature) || !signature.trim()) throw invalidCache()
  const { version, cached_at, expires_at, chatgpt_user_id, account_id, bundle } = exactTable(
    payload,
    ['version', 'cached_at', 'expires_at', 'chatgpt_user_id', 'account_id', 'bundle']
  )
  if (
    version !== 1 ||
    !isTimestamp(cached_at) ||
    !isTimestamp(expires_at) ||
    (chatgpt_user_id !== null && !isString(chatgpt_user_id)) ||
    (account_id !== null && !isString(account_id))
  )
    throw invalidCache()
  const { config_toml, requirements_toml } = exactTable(bundle, [
    'config_toml',
    'requirements_toml'
  ])
  const config = layerContents(config_toml),
    requirements = layerContents(requirements_toml)
  if (Date.parse(expires_at) <= now) return []
  return [...parseLayers('managed', config), ...parseLayers('requirements', requirements)]
}
