import { mkdir, utimes, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import zlib from 'node:zlib'

/** Registros con la forma de los de Claude Code y Codex. Todo lo que dicen es inventado. */
export const idInventado = (n: number) => `${String(n).padStart(8, '0')}-0000-4000-8000-000000000000`

const enLineas = (registros: readonly unknown[]) => registros.map((uno) => JSON.stringify(uno)).join('\n') + '\n'

interface Turno {
  usuario?: string
  agente?: string
  /** Salida de una herramienta: no es algo que se dijo. */
  resultado?: string
}

export interface ClaudeInventada {
  n: number
  carpeta: string
  /** ms epoch */
  fecha: number
  turnos: Turno[]
  titulo?: string
  entrada?: string
  lateral?: boolean
}

export function lineasDeClaude({ carpeta, fecha, turnos, titulo, entrada = 'cli', lateral = false }: ClaudeInventada) {
  const comun = { isSidechain: lateral, entrypoint: entrada, cwd: carpeta, timestamp: new Date(fecha).toISOString() }
  return enLineas([
    { type: 'mode', mode: 'normal' },
    { ...comun, type: 'user', isMeta: true, message: { role: 'user', content: 'aviso interno de la CLI' } },
    { ...comun, type: 'user', message: { role: 'user', content: '<command-name>/model</command-name>' } },
    ...turnos.flatMap(({ usuario, agente, resultado }) => [
      ...(usuario === undefined ? [] : [{ ...comun, type: 'user', message: { role: 'user', content: usuario } }]),
      ...(agente === undefined
        ? []
        : [{ ...comun, message: { role: 'assistant', content: [{ type: 'text', text: agente }] }, type: 'assistant' }]),
      ...(resultado === undefined
        ? []
        : [
            {
              ...comun,
              type: 'user',
              message: { role: 'user', content: [{ tool_use_id: 'x', type: 'tool_result', content: resultado }] },
            },
            { type: 'api-request-blob', message: { role: 'user', content: [{ type: 'text', text: resultado }] } },
          ]),
    ]),
    ...(titulo === undefined ? [] : [{ type: 'ai-title', aiTitle: titulo }]),
  ])
}

export async function escribirClaude(casa: string, inventada: ClaudeInventada): Promise<string> {
  const proyecto = inventada.carpeta.replace(/[^A-Za-z0-9]/g, '-')
  const ruta = join(casa, 'projects', proyecto, `${idInventado(inventada.n)}.jsonl`)
  await mkdir(dirname(ruta), { recursive: true })
  await writeFile(ruta, lineasDeClaude(inventada))
  await utimes(ruta, inventada.fecha / 1_000, inventada.fecha / 1_000)
  return ruta
}

export interface CodexInventada {
  n: number
  carpeta: string
  fecha: number
  usuario: string
  /** Lo siguiente que pidió. */
  despues?: string
  agente: string
  source?: unknown
  origen?: string
  comprimida?: boolean
}

export async function escribirCodex(casa: string, inventada: CodexInventada): Promise<string> {
  const { n, carpeta, fecha, usuario, despues, agente, source = 'cli', origen = 'user', comprimida = false } = inventada
  const mensaje = (role: string, type: string, text: string) => ({
    type: 'response_item',
    payload: { type: 'message', role, content: [{ type, text }] },
  })
  const texto = enLineas([
    { type: 'session_meta', payload: { id: idInventado(n), cwd: carpeta, source, thread_source: origen } },
    mensaje('developer', 'input_text', 'instrucciones retefuente'),
    mensaje('user', 'input_text', '<environment_context>shell</environment_context>'),
    mensaje('user', 'input_text', usuario),
    { type: 'response_item', payload: { type: 'function_call_output', output: 'salida secreta' } },
    mensaje('assistant', 'output_text', agente),
    ...(despues === undefined ? [] : [mensaje('user', 'input_text', despues)]),
  ])
  const ruta = join(casa, `sessions/2026/01/02/rollout-2026-01-02T03-04-05-${idInventado(n)}.jsonl`)
  const suya = comprimida ? `${ruta}.zst` : ruta
  await mkdir(dirname(suya), { recursive: true })
  await writeFile(suya, comprimida ? zlib.zstdCompressSync(texto) : texto)
  await utimes(suya, fecha / 1_000, fecha / 1_000)
  return suya
}
