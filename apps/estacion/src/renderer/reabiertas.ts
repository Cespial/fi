import type { SessionAttention, SessionInfo } from '@estacion/protocol'
import type { AgenteConfig } from '../shared/config-tipos.js'
import { lanzamientoDeComando, type Lanzamiento } from './agentes.js'
import { leerOrigen, leerPrefill, type TerminalGuardada } from './espacio-guardado.js'

/**
 * Una terminal que fi volvió a abrir. Para el daemon es un shell sin comando:
 * esto recuerda de cuál venía y qué se dejó escrito en ella.
 */
export interface Reabierta extends Pick<TerminalGuardada, 'prefill' | 'reanuda' | 'agente' | 'origen'> {
  /** `limpia`: shell sin nada escrito. `escrita`: con su línea, sin Enter. `enviada`: ya se envió alguna línea. */
  fase: 'limpia' | 'escrita' | 'enviada'
  /** Alguien pudo cambiar lo escrito: ya no se sabe qué ejecutaría un Enter. */
  tocada: boolean
}
export type Reabiertas = ReadonlyMap<string, Reabierta>

const CLAVE = 'fi.reabiertas'
/** El daemon escribe la línea en el primer prompt o, sin marcas del shell, a los 3 s. */
const ESCRITA_SEGURO_MS = 4_000

/** La sesión con el comando y la carpeta que tenía antes de reabrirse: así la reconocen las reglas de proyectos. */
export function conOrigen(sesion: SessionInfo, reabiertas: Reabiertas): SessionInfo {
  const origen = reabiertas.get(sesion.id)?.origen
  return origen ? { ...sesion, ...origen } : sesion
}

const enElPrompt = (atencion: SessionAttention | null) => atencion?.source === 'mark' && atencion.state === 'idle'

/** Si el daemon ya escribió su línea. */
export function lineaEscrita(sesion: SessionInfo, atencion: SessionAttention | null, ahora: number): boolean {
  return enElPrompt(atencion) || ahora - sesion.createdAt >= ESCRITA_SEGURO_MS
}

/** Lo que hace el Enter en una reabierta. `lanzamiento`: el agente que arrancó con él. */
export function alEnviarLinea(
  reabierta: Reabierta,
  sesion: SessionInfo,
  atencion: SessionAttention | null,
  agentes: readonly AgenteConfig[],
  ahora: number,
): { reabierta: Reabierta; lanzamiento: Lanzamiento | null } {
  // Con otra línea ya no es aquel proceso.
  if (reabierta.fase !== 'escrita' || reabierta.tocada || !lineaEscrita(sesion, atencion, ahora)) {
    return { reabierta: { ...reabierta, fase: 'enviada', origen: null }, lanzamiento: null }
  }
  const agente = agentes.find(({ id }) => id === reabierta.agente)
  const lanzamiento = lanzamientoDeComando(reabierta.prefill, agentes) ?? (agente ? { agente, modelo: null } : null)
  return { reabierta: { ...reabierta, fase: 'enviada' }, lanzamiento }
}

/**
 * Si se puede reanudar su agente sin sorpresas: la línea que fi dejó escrita
 * sigue intacta, o no se escribió ninguna y se escribe al confirmar. Exige el prompt del shell visto por el daemon: sin él (otro shell,
 * un `.zshrc` lento) no se puede asegurar, y no se ofrece.
 */
export function esReanudable(
  { fase, tocada, reanuda, prefill }: Reabierta,
  sesion: SessionInfo,
  atencion: SessionAttention | null,
): boolean {
  const lista = fase === 'limpia' || (fase === 'escrita' && !tocada)
  return reanuda && prefill !== null && lista && sesion.alive && enElPrompt(atencion)
}

export function guardarReabiertas(reabiertas: Reabiertas): void {
  try {
    localStorage.setItem(CLAVE, JSON.stringify(Object.fromEntries(reabiertas)))
  } catch {
    // Sin sitio: tras cerrar y abrir la ventana se pierden sus nombres.
  }
}

/** Sobreviven a cerrar y abrir la ventana. */
export function leerReabiertas(): Map<string, Reabierta> {
  const leidas = new Map<string, Reabierta>()
  try {
    const crudo: unknown = JSON.parse(localStorage.getItem(CLAVE) ?? '{}')
    for (const [id, valor] of Object.entries(crudo as object)) {
      const { fase, tocada, prefill, reanuda, agente, origen } = valor as Record<string, unknown>
      if (fase !== 'limpia' && fase !== 'escrita' && fase !== 'enviada') continue
      leidas.set(id, {
        fase,
        tocada: tocada !== false,
        prefill: leerPrefill(prefill),
        reanuda: reanuda === true,
        agente: typeof agente === 'string' ? agente : null,
        origen: leerOrigen(origen),
      })
    }
  } catch {
    // Corrupto: como si no hubiera ninguna.
  }
  return leidas
}
