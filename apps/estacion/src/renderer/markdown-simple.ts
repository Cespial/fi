export type MarkdownInline =
  | { tipo: 'texto'; texto: string }
  | { tipo: 'codigo'; texto: string }
  | { tipo: 'enfasis'; contenido: MarkdownInline[] }
  | { tipo: 'fuerte'; contenido: MarkdownInline[] }
  | { tipo: 'enlace'; contenido: MarkdownInline[]; url: string }

export type MarkdownBlock =
  | { tipo: 'parrafo'; contenido: MarkdownInline[] }
  | { tipo: 'titulo'; nivel: 1 | 2 | 3 | 4 | 5 | 6; contenido: MarkdownInline[] }
  | { tipo: 'codigo'; texto: string; lenguaje: string | null }
  | { tipo: 'lista'; ordenada: boolean; elementos: MarkdownInline[][] }
  | { tipo: 'tabla'; encabezados: MarkdownInline[][]; filas: MarkdownInline[][][] }

export interface BloqueTexto {
  tipo: 'prosa' | 'codigo'
  texto: string
  lenguaje: string | null
}

const MAX_INLINE_DEPTH = 6
const FENCE = /^\s*```([^`]*)$/
const HEADING = /^(#{1,6})\s+(.+)$/
const LIST_ITEM = /^\s*(?:([-+*])|(\d+)\.)\s+(.+)$/
const TABLE_SEPARATOR_CELL = /^:?-{3,}:?$/

function appendText(nodes: MarkdownInline[], text: string): void {
  if (text === '') return
  const last = nodes.at(-1)
  if (last?.tipo === 'texto') last.texto += text
  else nodes.push({ tipo: 'texto', texto: text })
}

function safeHttpsUrl(raw: string): string | null {
  try {
    const url = new URL(raw)
    return url.protocol === 'https:' && url.username === '' && url.password === '' ? url.href : null
  } catch {
    return null
  }
}

function findClosing(text: string, marker: string, from: number): number {
  let index = from
  while (index < text.length) {
    const found = text.indexOf(marker, index)
    if (found < 0) return -1
    if (found === 0 || text[found - 1] !== '\\') return found
    index = found + marker.length
  }
  return -1
}

/**
 * Subset inline deliberadamente pequeño. Nunca produce HTML y un enlace solo
 * adquiere semántica interactiva cuando su destino HTTPS es válido y no lleva
 * credenciales embebidas. Lo demás permanece como texto visible.
 */
export function parsearInline(text: string, depth = 0): MarkdownInline[] {
  if (text === '' || depth >= MAX_INLINE_DEPTH) return text === '' ? [] : [{ tipo: 'texto', texto: text }]
  const nodes: MarkdownInline[] = []
  let index = 0
  while (index < text.length) {
    const character = text[index]!
    if (character === '\\' && index + 1 < text.length && /[\\`*_[\]()|]/.test(text[index + 1]!)) {
      appendText(nodes, text[index + 1]!)
      index += 2
      continue
    }

    if (character === '`') {
      const closing = findClosing(text, '`', index + 1)
      if (closing > index + 1) {
        nodes.push({ tipo: 'codigo', texto: text.slice(index + 1, closing) })
        index = closing + 1
        continue
      }
    }

    if (character === '[') {
      const labelEnd = findClosing(text, ']', index + 1)
      if (labelEnd > index + 1 && text[labelEnd + 1] === '(') {
        const urlEnd = findClosing(text, ')', labelEnd + 2)
        if (urlEnd > labelEnd + 2) {
          const rawUrl = text.slice(labelEnd + 2, urlEnd).trim()
          const url = safeHttpsUrl(rawUrl)
          if (url !== null) {
            nodes.push({
              tipo: 'enlace',
              contenido: parsearInline(text.slice(index + 1, labelEnd), depth + 1),
              url,
            })
            index = urlEnd + 1
            continue
          }
        }
      }
    }

    const previousIsWord = /[\p{L}\p{N}]/u.test(text[index - 1] ?? '')
    const insideWord = previousIsWord && /[\p{L}\p{N}]/u.test(text[index + 1] ?? '')
    const doubleInsideWord = previousIsWord && /[\p{L}\p{N}]/u.test(text[index + 2] ?? '')
    const strongMarker =
      !doubleInsideWord && text.startsWith('**', index)
        ? '**'
        : !doubleInsideWord && text.startsWith('__', index)
          ? '__'
          : null
    if (strongMarker !== null) {
      const closing = findClosing(text, strongMarker, index + 2)
      if (closing > index + 2) {
        nodes.push({
          tipo: 'fuerte',
          contenido: parsearInline(text.slice(index + 2, closing), depth + 1),
        })
        index = closing + 2
        continue
      }
    }

    if ((character === '*' || character === '_') && !insideWord) {
      const closing = findClosing(text, character, index + 1)
      if (closing > index + 1) {
        nodes.push({
          tipo: 'enfasis',
          contenido: parsearInline(text.slice(index + 1, closing), depth + 1),
        })
        index = closing + 1
        continue
      }
    }

    appendText(nodes, character)
    index++
  }
  return nodes
}

function splitTableRow(line: string): string[] {
  const trimmed = line.trim().replace(/^\|/, '').replace(/\|$/, '')
  const cells: string[] = []
  let current = ''
  let escaped = false
  for (const character of trimmed) {
    if (escaped) {
      current += character
      escaped = false
    } else if (character === '\\') {
      escaped = true
      current += character
    } else if (character === '|') {
      cells.push(current.trim())
      current = ''
    } else {
      current += character
    }
  }
  if (escaped) current += '\\'
  cells.push(current.trim())
  return cells
}

function esSeparadorTabla(line: string, columns: number): boolean {
  const cells = splitTableRow(line)
  return columns > 0 && cells.length === columns && cells.every((cell) => TABLE_SEPARATOR_CELL.test(cell))
}

function esInicioDeBloque(lines: string[], index: number): boolean {
  const line = lines[index] ?? ''
  if (line.trim() === '' || FENCE.test(line) || HEADING.test(line) || LIST_ITEM.test(line)) return true
  const headerCells = line.includes('|') ? splitTableRow(line) : []
  return headerCells.length > 1 && esSeparadorTabla(lines[index + 1] ?? '', headerCells.length)
}

/** Parser de bloques seguro y determinista; no interpreta HTML crudo. */
export function parsearMarkdown(text: string): MarkdownBlock[] {
  const lines = text.replace(/\r\n?/g, '\n').split('\n')
  const blocks: MarkdownBlock[] = []
  let index = 0
  while (index < lines.length) {
    const line = lines[index]!
    if (line.trim() === '') {
      index++
      continue
    }

    const fence = line.match(FENCE)
    if (fence !== null) {
      const language = (fence[1] ?? '').trim().split(/\s+/, 1)[0] ?? ''
      const content: string[] = []
      index++
      while (index < lines.length && !FENCE.test(lines[index]!)) content.push(lines[index++]!)
      if (index < lines.length) index++
      blocks.push({ tipo: 'codigo', texto: content.join('\n'), lenguaje: language === '' ? null : language })
      continue
    }

    const heading = line.match(HEADING)
    if (heading !== null) {
      blocks.push({
        tipo: 'titulo',
        nivel: heading[1]!.length as 1 | 2 | 3 | 4 | 5 | 6,
        contenido: parsearInline(heading[2]!),
      })
      index++
      continue
    }

    const headerCells = line.includes('|') ? splitTableRow(line) : []
    if (headerCells.length > 1 && esSeparadorTabla(lines[index + 1] ?? '', headerCells.length)) {
      index += 2
      const rows: MarkdownInline[][][] = []
      while (index < lines.length && lines[index]!.includes('|') && lines[index]!.trim() !== '') {
        const cells = splitTableRow(lines[index]!)
        if (cells.length !== headerCells.length) break
        rows.push(cells.map((cell) => parsearInline(cell)))
        index++
      }
      blocks.push({
        tipo: 'tabla',
        encabezados: headerCells.map((cell) => parsearInline(cell)),
        filas: rows,
      })
      continue
    }

    const listItem = line.match(LIST_ITEM)
    if (listItem !== null) {
      const ordered = listItem[2] !== undefined
      const items: MarkdownInline[][] = []
      while (index < lines.length) {
        const next = lines[index]!.match(LIST_ITEM)
        if (next === null || (next[2] !== undefined) !== ordered) break
        items.push(parsearInline(next[3]!))
        index++
      }
      blocks.push({ tipo: 'lista', ordenada: ordered, elementos: items })
      continue
    }

    const paragraph = [line]
    index++
    while (index < lines.length && !esInicioDeBloque(lines, index)) paragraph.push(lines[index++]!)
    blocks.push({ tipo: 'parrafo', contenido: parsearInline(paragraph.join('\n')) })
  }
  return blocks
}

/** Adaptador legacy; el renderer nuevo consume el AST estructurado. */
export function partirEnBloques(text: string): BloqueTexto[] {
  const textOfInline = (nodes: MarkdownInline[]): string =>
    nodes
      .map((node) => (node.tipo === 'texto' || node.tipo === 'codigo' ? node.texto : textOfInline(node.contenido)))
      .join('')
  return parsearMarkdown(text).map((block) => {
    if (block.tipo === 'codigo') return { tipo: 'codigo', texto: block.texto, lenguaje: block.lenguaje }
    if (block.tipo === 'titulo' || block.tipo === 'parrafo') {
      return { tipo: 'prosa', texto: textOfInline(block.contenido), lenguaje: null }
    }
    if (block.tipo === 'lista') {
      return { tipo: 'prosa', texto: block.elementos.map(textOfInline).join('\n'), lenguaje: null }
    }
    return {
      tipo: 'prosa',
      texto: [block.encabezados, ...block.filas].map((row) => row.map(textOfInline).join(' | ')).join('\n'),
      lenguaje: null,
    }
  })
}
