import type { ActivityEvent } from '../contracts/activity.ts'
export type ActivityInput = Omit<ActivityEvent, 'seq' | 'at'>
export const cut = (text: string, limit: number) =>
  text.slice(0, limit).replace(/[\uD800-\uDBFF]$/, '')
export const activityRedacted = '[REDACTED]'
export const privateKeyMarker =
  /-----(BEGIN|END) ([A-Z0-9 _./-]{0,128}PRIVATE KEY[A-Z0-9 _./-]{0,128}?)-----/gi
const partialPrivateKeyMarker =
  /(?:-----(?:BEGIN|END) [A-Z0-9 _./-]{0,280}-{0,4}|-----(?:B(?:E(?:G(?:I(?:N)?)?)?)?|E(?:N(?:D)?)?)?|-{1,4})$/i
const maxPrivateKeyCarry = 512

export function createPrivateKeyMasker() {
  let active: string | undefined,
    carry = '',
    tainted = false
  return {
    mask(text: string) {
      if (tainted) return ''
      const clean = (carry + text).replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '')
      let out = '',
        cursor = 0
      for (const match of clean.matchAll(privateKeyMarker)) {
        const index = match.index ?? 0
        const marker = match[1]!.toUpperCase(),
          type = match[2]!.toUpperCase()
        if (!active) {
          out += clean.slice(cursor, index) + activityRedacted
          if (marker === 'BEGIN') active = type
        } else if (marker === 'END' && active === type) {
          active = undefined
        }
        cursor = index + match[0].length
      }
      const rest = clean.slice(cursor)
      const partial = partialPrivateKeyMarker.exec(rest)
      const held = partial ? partial[0] : ''
      const settled = partial ? rest.slice(0, partial.index) : rest
      if (held.length > maxPrivateKeyCarry) {
        tainted = true
        carry = ''
        return active ? '' : out + settled + activityRedacted
      }
      carry = held
      if (!active) out += settled
      return out
    },
    taint() {
      tainted = true
      carry = ''
    }
  }
}

// A hostname after @ must not qualify for the numeric source-location exception.
const sourceLocation =
  /(?<!@)\b[\w.-]{1,160}\.(?:[cm]?[jt]sx?|jsonc?|ya?ml|toml|ini|xml|mdx?|rst|txt|html?|css|scss|py|rb|go|rs|java|kt|swift|c|cc|cpp|h|hpp|cs|php|vue|svelte|sh|ps1|sql):\d+(?:[-:]\d+)?(?=$|[\s\x60、。，；：！？（）()\[\],;!?{}“”‘’]|\.(?!\w))/
const programmingKey = /(?:session|sort|primary|foreign|cache|dict|row|item)[_-]key|hotkey/
const credentialName =
  /(?:[\w.-]{1,128}key[\w.-]*|[\w.-]{0,64}(?:token|secret|password|passwd|credential)[\w.-]{0,64})/
const credentialValue = /(?:"(?:\\[^\r\n]|[^"\\\r\n])*"?|'(?:\\[^\r\n]|[^'\\\r\n])*'?|[^\s,;&}]+)/
const namePattern = String.raw`(?!(?:${programmingKey.source})(?=["'\s:=]))${credentialName.source}`
const sensitivePair = String.raw`(\b${namePattern}["']?\s*[:=]\s*)${credentialValue.source}`
const locationOrPair = new RegExp(sourceLocation.source + '|' + sensitivePair, 'gi')
const credentialFlag = new RegExp(
  String.raw`(--${namePattern}(?:[ \t]*[=:][ \t]*|[ \t]+))${credentialValue.source}`,
  'gi'
)

// Only unmatched closers at the very end can be syntax outside the value.
function closingSyntax(value: string) {
  if (!/[)\]]$/.test(value)) return ''
  let round = 0,
    square = 0,
    start = value.length
  for (let i = 0; i < value.length; i++) {
    const c = value[i]
    if (c === '(') round++
    if (c === '[') square++
    if ((c === ')' && !round) || (c === ']' && !square)) {
      start = Math.min(start, i)
      continue
    }
    if (c === ')') round--
    if (c === ']') square--
    start = value.length
  }
  return value.slice(start)
}

const gitCommand =
  /(?:^|[\r\n;&|])[ \t]*git[ \t]+(?:push|branch|checkout|switch|remote|fetch)(?:[ \t]+--?[\w-]+)*[ \t]*$/
const sshRemote = /^git@[\w.-]+:[\w.-]+(?:\/[\w.-]+)+$/

export function sanitizeActivityText(text: string) {
  return redact(text).text
}
export function redact(text: string) {
  let count = 0
  const redacted = activityRedacted
  const replace = (match: string, prefix = '', suffix = '') => {
    const result = prefix + redacted + suffix
    if (
      result !== match &&
      !/^(['"]?)(?:Bearer |Basic |Token )?\[REDACTED\]\1$/i.test(match.slice(prefix.length))
    )
      count++
    return result
  }
  function credential(match: string, prefix: string) {
    if (!prefix) return match
    const value = match.slice(prefix.length)
    const suffix = closingSyntax(value)
    if (/^(['"]?)\[REDACTED\]\1$/.test(value.slice(0, value.length - suffix.length))) return match
    return replace(match, prefix, suffix)
  }
  const masked = text
    .replace(
      /((?:https?|\b[a-z][a-z0-9+.-]{0,31}):\/\/)[^\s/?"'<>#@:]+:[ \t]*\r?\n[ \t]*[^\s@]+/gi,
      (m, p) => replace(m, p)
    )
    .replace(
      /(\b(?:authorization|proxy-authorization)\s*:\s*bearer|\b(?:bearer|basic|token))[ \t]*\r?\n[ \t]*(?![=:])[\w+/=.-]+/gi,
      (m, p) => replace(m, p + ' ')
    )
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '')
    .replace(
      /-----BEGIN ([A-Z0-9 _./-]{0,128}PRIVATE KEY[A-Z0-9 _./-]{0,128}?)-----[\s\S]*?(?:-----END \1-----|$)/gi,
      (m) => replace(m)
    )
    .replace(/-----END [A-Z0-9 _./-]{0,128}PRIVATE KEY[A-Z0-9 _./-]{0,128}?-----/gi, (m) =>
      replace(m)
    )
    .replace(/((?:https?|\b[a-z][a-z0-9+.-]{0,31}):\/\/)[^\s/?"'<>#@]+@/gi, (m, p) =>
      replace(m, p, '@')
    )
    .replace(
      /((?:https?|\b[a-z][a-z0-9+.-]{0,31}):\/\/)[^\s\/?"'<>#@:]+:(?!\d+(?:[/?#\s]|$))[^\s/@?"'<>#]*(?=$|\s)/gi,
      (m, p) => replace(m, p)
    )
    .replace(
      /((?:authorization|proxy-authorization|x-api-key|cookie|set-cookie)["']?\s*:\s*)[^\r\n]+/gi,
      (m, p) => replace(m, p)
    )
    .replace(
      /((?:bearer|basic|(?<!--[\w.-]{0,128})token)[ \t]+)(?!\[REDACTED\]|[=:])[\w+/=.-]+/gi,
      (m, p) => replace(m, p)
    )
    .replace(
      /((?:^|\s)(?:--user(?:=|\s+)|-u(?:=|\s*)))(?:"(?:\\[^\r\n]|[^":\\\r\n])*:(?:\\[^\r\n]|[^"\\\r\n])*"?|'[^'\r\n]*:[^'\r\n]*'?|[^\s:]+:(?:"(?:\\[^\r\n]|[^"\\\r\n])*"?|'[^'\r\n]*'?|\S+))/gi,
      (match, prefix: string, offset: number, input: string) => {
        if (
          /^[ \t]-u[ \t]+$/.test(prefix) &&
          sshRemote.test(match.slice(prefix.length)) &&
          gitCommand.test(input.slice(0, offset))
        )
          return match
        return replace(match, prefix)
      }
    )
    .replace(
      /(\b[\w.-]{1,128}@[\w.-]{1,255}:)(?!\[REDACTED\])(?:"[^"\r\n]*"|'[^'\r\n]*'|\d+\b)/g,
      (m, p) => replace(m, p)
    )
    .replace(locationOrPair, credential)
    .replace(credentialFlag, credential)
    .replace(
      /\b(?:sk-[a-z0-9_-]{3,}|gh[pousr]_[a-z0-9_]{4,}|github_pat_[a-z0-9_]{8,}|x(?:ox[baprs]|app|wfp)-[a-z0-9-]{8,}|npm_[a-z0-9]{8,}|glpat-[a-z0-9_-]{4,}|AIza[a-z0-9_-]{8,}|AKIA[a-z0-9]{8,})\b/gi,
      (match) =>
        /^sk-(?:[A-Z]{2}|[A-Z][a-z]{3}(?:-(?:[A-Z]{2}|\d{3}))?)$/.test(match)
          ? match
          : replace(match)
    )
  return { text: masked, count }
}

const thinkingLimit = 4000

function normalizeThinking(value: string) {
  return value
    .replace(/\r\n?/g, '\n')
    .replace(/\t/g, ' ')
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '')
    .replace(/[\x00-\x09\x0b-\x1f\x7f]/g, '')
}

export function thinkingText(value: string) {
  return sanitizeActivityText(normalizeThinking(value))
}

// Keep the unfinished word and any credential clause until a safe boundary.
// If an unresolved clause grows too long, fail closed for the rest of that line.
const sensitive =
  /(?:(?:https?|\b[a-z][a-z0-9+.-]{0,31}):\/\/|^git\b|(?:^|\s)(?:--user|-u)|authorization|cookie|bearer|basic|token|key|secret|password|passwd|credential)/i
const openPrefix = /(?:--user|-u|bearer|basic|token|[:=])\s*$/i
export function createThinkingStream() {
  let tail = '',
    discard = false
  function write(value: string) {
    const parts = normalizeThinking(value).split('\n')
    let out = ''
    for (let i = 0; i < parts.length; i++) {
      const newline = i < parts.length - 1
      if (!discard) {
        tail += parts[i]
        if (newline && !openPrefix.test(tail)) {
          out += sanitizeActivityText(tail) + '\n'
          tail = ''
        } else {
          const marker = tail.search(sensitive)
          const boundary = marker < 0 ? tail.length : marker
          const before = tail.slice(0, boundary)
          // Once a non-quoted value has ended, publish it only after full redaction.
          const ended =
            marker >= 0 &&
            /\s$/.test(tail) &&
            !openPrefix.test(tail) &&
            // Keep the Git subcommand until a possible -u argument is complete.
            !/^git\s*$/.test(tail) &&
            !gitCommand.test(tail) &&
            !/authorization|cookie|["']|(?:key[\w.-]*|password|secret|credential)\s*$/i.test(tail)
          const cut = ended ? tail.length : before.lastIndexOf(' ') + 1
          if (cut) {
            out += sanitizeActivityText(tail.slice(0, cut))
            tail = tail.slice(cut)
          }
          if (newline) tail += '\n'
          if (tail.length > thinkingLimit) {
            tail = ''
            discard = true
            out += activityRedacted
          }
        }
      }
      if (newline) discard = false
    }
    return out
  }
  return Object.assign(write, {
    flush() {
      const result = sanitizeActivityText(tail)
      tail = ''
      return result
    }
  })
}

export function thinkingParts(value: string) {
  const parts: string[] = []
  while (value.length > thinkingLimit) {
    const prefix = cut(value, thinkingLimit)
    const newline = prefix.lastIndexOf('\n')
    const end = newline >= thinkingLimit / 2 ? newline + 1 : prefix.length
    parts.push(value.slice(0, end))
    value = value.slice(end)
  }
  if (value) parts.push(value)
  return parts
}

export function streamMask() {
  const keys = createPrivateKeyMasker()
  const credentials = createThinkingStream()
  return Object.assign((value: string) => credentials(keys.mask(value)), {
    flush: credentials.flush
  })
}

// Recheck each channel as a continuous stream at the storage and response boundary.
export function safeActivity(events: ActivityEvent[]) {
  const result = events.map((event) => ({ ...event, ...bounded(event) }))
  for (const kind of ['thinking', 'text', 'log']) {
    const channel = events.filter((event) => event.kind === kind && event.detail)
    const joined = channel.map((event) => event.detail).join(kind === 'log' ? '\n' : '')
    if (joined !== sanitizeActivityText(joined)) {
      for (const event of result)
        if (event.kind === kind && event.detail) event.detail = activityRedacted
    }
  }
  return result
}

export function bounded({ label, detail, tool, ...event }: ActivityInput): ActivityInput {
  const limit = (value: string | null, length: number) =>
    value === null ? null : cut(sanitizeActivityText(value), length)
  return {
    ...event,
    label: cut(sanitizeActivityText(label), 120),
    ...(detail === undefined
      ? {}
      : {
          detail: event.kind === 'thinking' && detail ? thinkingText(detail) : limit(detail, 400)
        }),
    ...(tool === undefined ? {} : { tool: limit(tool, 120) })
  }
}
