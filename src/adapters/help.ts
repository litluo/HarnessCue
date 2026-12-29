export const commonEfforts = ['low', 'medium', 'high', 'xhigh', 'max'] as const
const choice = String.raw`(?:"[^"\r\n]+"|'[^'\r\n]+'|[^,|\s)\]}]+)`
const labeledChoices = new RegExp(
  String.raw`\b(?:choices|possible values):\s*(?:\[\s*)?(${choice}(?:\s*[,|]\s*${choice})*)`,
  'i'
)
const enclosedChoices =
  /\(([^()]*[,|][^()]*)\)|\[([^\[\]]*[,|][^\[\]]*)\]|<([^<>]*[,|][^<>]*)>|\{([^{}]*[,|][^{}]*)\}/

export function helpOption(
  help: string,
  flag:
    | '--model'
    | '--reasoning-effort'
    | '--effort'
    | '--settings'
    | '--disable-slash-commands'
    | '--output-format'
) {
  const lines = help.split(/\r?\n/)
  const declaration = new RegExp('^\\s*(?:-[a-zA-Z0-9],?\\s+)?' + flag + '(?=[\\s=]|$)')
  const index = lines.findIndex((line) => declaration.test(line))
  if (index === -1) return
  const description = [lines[index]]
  for (const line of lines.slice(index + 1)) {
    if (!/^\s+[^\s-]/.test(line)) break
    description.push(line.trim())
  }
  return description.join(' ')
}

export function helpChoices(option: string, valid: (value: string) => boolean) {
  const explicit = labeledChoices.exec(option)?.[1]
  const plain = enclosedChoices.exec(option)?.slice(1).find(Boolean)
  const values = (explicit ?? plain ?? '')
    .split(/[,|]/)
    .map((value) => value.trim().replace(/^(["'])(.*)\1$/, '$2'))
  if (!explicit && values.some((value) => !valid(value))) return []
  return [...new Set(values.filter((value) => !/^default:$/i.test(value) && valid(value)))]
}
