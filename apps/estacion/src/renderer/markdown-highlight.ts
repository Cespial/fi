export type TipoTokenCodigo = 'texto' | 'comentario' | 'cadena' | 'numero' | 'palabra' | 'operador' | 'etiqueta'

export interface TokenCodigo {
  tipo: TipoTokenCodigo
  texto: string
}

const ALIASES: Record<string, string> = {
  js: 'javascript',
  jsx: 'javascript',
  ts: 'typescript',
  tsx: 'typescript',
  py: 'python',
  sh: 'shell',
  bash: 'shell',
  zsh: 'shell',
  html: 'markup',
  xml: 'markup',
  md: 'markdown',
  yml: 'yaml',
}

const LABELS: Record<string, string> = {
  javascript: 'JavaScript',
  typescript: 'TypeScript',
  python: 'Python',
  shell: 'Shell',
  json: 'JSON',
  css: 'CSS',
  markup: 'HTML/XML',
  markdown: 'Markdown',
  yaml: 'YAML',
  sql: 'SQL',
}

const KEYWORDS: Record<string, Set<string>> = {
  javascript: new Set([
    'async',
    'await',
    'break',
    'case',
    'catch',
    'class',
    'const',
    'continue',
    'default',
    'delete',
    'do',
    'else',
    'export',
    'extends',
    'finally',
    'for',
    'from',
    'function',
    'if',
    'import',
    'in',
    'instanceof',
    'let',
    'new',
    'of',
    'return',
    'static',
    'super',
    'switch',
    'this',
    'throw',
    'try',
    'typeof',
    'var',
    'void',
    'while',
    'yield',
    'true',
    'false',
    'null',
    'undefined',
  ]),
  typescript: new Set([
    'abstract',
    'any',
    'as',
    'asserts',
    'async',
    'await',
    'boolean',
    'break',
    'case',
    'catch',
    'class',
    'const',
    'continue',
    'declare',
    'default',
    'delete',
    'do',
    'else',
    'enum',
    'export',
    'extends',
    'false',
    'finally',
    'for',
    'from',
    'function',
    'if',
    'implements',
    'import',
    'in',
    'infer',
    'instanceof',
    'interface',
    'is',
    'keyof',
    'let',
    'namespace',
    'never',
    'new',
    'null',
    'number',
    'object',
    'of',
    'private',
    'protected',
    'public',
    'readonly',
    'return',
    'satisfies',
    'static',
    'string',
    'super',
    'switch',
    'this',
    'throw',
    'true',
    'try',
    'type',
    'typeof',
    'undefined',
    'unknown',
    'var',
    'void',
    'while',
    'yield',
  ]),
  python: new Set([
    'and',
    'as',
    'assert',
    'async',
    'await',
    'break',
    'class',
    'continue',
    'def',
    'del',
    'elif',
    'else',
    'except',
    'False',
    'finally',
    'for',
    'from',
    'global',
    'if',
    'import',
    'in',
    'is',
    'lambda',
    'None',
    'nonlocal',
    'not',
    'or',
    'pass',
    'raise',
    'return',
    'True',
    'try',
    'while',
    'with',
    'yield',
  ]),
  shell: new Set([
    'case',
    'do',
    'done',
    'elif',
    'else',
    'esac',
    'export',
    'fi',
    'for',
    'function',
    'if',
    'in',
    'local',
    'then',
    'while',
  ]),
  json: new Set(['true', 'false', 'null']),
  css: new Set(['@media', '@supports', '@keyframes', 'important']),
  sql: new Set([
    'SELECT',
    'FROM',
    'WHERE',
    'JOIN',
    'LEFT',
    'RIGHT',
    'INNER',
    'OUTER',
    'ON',
    'AS',
    'AND',
    'OR',
    'NOT',
    'NULL',
    'INSERT',
    'INTO',
    'VALUES',
    'UPDATE',
    'SET',
    'DELETE',
    'CREATE',
    'ALTER',
    'DROP',
    'GROUP',
    'ORDER',
    'BY',
    'HAVING',
    'LIMIT',
    'OFFSET',
  ]),
}

function push(tokens: TokenCodigo[], tipo: TipoTokenCodigo, texto: string): void {
  const last = tokens.at(-1)
  if (last?.tipo === tipo) last.texto += texto
  else tokens.push({ tipo, texto })
}

export function normalizarLenguaje(language: string | null): string | null {
  if (language === null) return null
  const normalized = language.trim().toLowerCase()
  return ALIASES[normalized] ?? normalized
}

export function etiquetaLenguaje(language: string | null): string | null {
  const normalized = normalizarLenguaje(language)
  if (normalized === null || normalized === '') return null
  return LABELS[normalized] ?? normalized
}

/** Resaltado léxico acotado: mejora el escaneo sin intentar validar ni ejecutar código. */
export function resaltarCodigo(code: string, language: string | null): TokenCodigo[] {
  const normalized = normalizarLenguaje(language)
  if (normalized === null) return [{ tipo: 'texto', texto: code }]
  const tokens: TokenCodigo[] = []
  const keywords = KEYWORDS[normalized] ?? new Set<string>()
  let index = 0
  while (index < code.length) {
    const rest = code.slice(index)
    if (normalized === 'markup' && rest[0] === '<') {
      const end = rest.indexOf('>')
      if (end >= 0) {
        push(tokens, rest.startsWith('<!--') ? 'comentario' : 'etiqueta', rest.slice(0, end + 1))
        index += end + 1
        continue
      }
    }
    if (
      rest.startsWith('//') ||
      rest.startsWith('/*') ||
      (normalized === 'sql' && rest.startsWith('--')) ||
      (rest[0] === '#' && normalized !== 'css')
    ) {
      const block = rest.startsWith('/*')
      const end = block ? rest.indexOf('*/', 2) : rest.indexOf('\n')
      const length = end < 0 ? rest.length : end + (block ? 2 : 0)
      push(tokens, 'comentario', rest.slice(0, length))
      index += length
      continue
    }
    const quote = rest[0]
    if (quote === '"' || quote === "'" || quote === '`') {
      let end = 1
      while (end < rest.length) {
        if (rest[end] === '\\') end += 2
        else if (rest[end] === quote) {
          end++
          break
        } else end++
      }
      push(tokens, 'cadena', rest.slice(0, end))
      index += end
      continue
    }
    const number = rest.match(/^(?:0x[\da-f]+|\d+(?:\.\d+)?(?:e[+-]?\d+)?)/i)
    if (number !== null) {
      push(tokens, 'numero', number[0])
      index += number[0].length
      continue
    }
    const identifier = rest.match(/^[@$A-Za-z_][\w$-]*/)
    if (identifier !== null) {
      const value = identifier[0]
      const comparable = normalized === 'sql' ? value.toUpperCase() : value
      push(tokens, keywords.has(comparable) ? 'palabra' : 'texto', value)
      index += value.length
      continue
    }
    if (/^[{}()[\].,;:+*/%=!<>?&|~-]/.test(rest)) push(tokens, 'operador', rest[0]!)
    else push(tokens, 'texto', rest[0]!)
    index++
  }
  return tokens
}
