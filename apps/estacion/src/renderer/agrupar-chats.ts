import type { ChatInfo } from '@estacion/protocol'
import { shortenPath } from './display-name.js'

export type OrdenChats = 'recencia' | 'proyecto'

export interface GrupoChats {
  key: string
  label: string
  chats: ChatInfo[]
}

const DIA = 24 * 60 * 60 * 1000

function cubo(ultimaActividad: number, ahora: number): string {
  const edad = ahora - ultimaActividad
  if (edad < DIA) return 'Hoy'
  if (edad < 2 * DIA) return 'Ayer'
  if (edad < 7 * DIA) return 'Esta semana'
  return 'Anteriores'
}

const ORDEN_CUBOS = ['Hoy', 'Ayer', 'Esta semana', 'Anteriores']

/** Recencia estilo ChatGPT, o por proyecto: el usuario elige y se recuerda. */
export function agruparChats(chats: ChatInfo[], orden: OrdenChats, ahora: number, home: string): GrupoChats[] {
  if (orden === 'proyecto') {
    const porCwd = new Map<string, ChatInfo[]>()
    for (const chat of chats) {
      // El proyecto elegido por el usuario es la identidad estable. `cwd`
      // puede ser un worktree efímero distinto para cada chat del mismo repo.
      const lista = porCwd.get(chat.sourceCwd)
      if (lista) lista.push(chat)
      else porCwd.set(chat.sourceCwd, [chat])
    }
    return [...porCwd.entries()]
      .map(([cwd, lista]) => ({
        key: cwd,
        label: cwd === home ? '~' : (cwd.split('/').filter(Boolean).at(-1) ?? shortenPath(cwd, home)),
        chats: [...lista].sort((a, b) => b.ultimaActividad - a.ultimaActividad),
      }))
      .sort((a, b) => (b.chats[0]?.ultimaActividad ?? 0) - (a.chats[0]?.ultimaActividad ?? 0))
  }

  const porCubo = new Map<string, ChatInfo[]>()
  for (const chat of chats) {
    const clave = cubo(chat.ultimaActividad, ahora)
    const lista = porCubo.get(clave)
    if (lista) lista.push(chat)
    else porCubo.set(clave, [chat])
  }
  return ORDEN_CUBOS.filter((clave) => porCubo.has(clave)).map((clave) => ({
    key: clave,
    label: clave,
    chats: [...porCubo.get(clave)!].sort((a, b) => b.ultimaActividad - a.ultimaActividad),
  }))
}
