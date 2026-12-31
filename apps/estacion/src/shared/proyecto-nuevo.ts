import { esListaDeProyectos, type ProyectoConfig } from './config-tipos.js'

/** Lo que fi escribiría en `config.json` para una carpeta que no es de ningún proyecto. */
export interface PropuestaProyecto {
  proyecto: ProyectoConfig
  /** La de lo que se enseña: al confirmar, tiene que seguir siendo la misma. */
  huella: string
  /** Por qué fi no puede escribir el archivo; `null` = puede. */
  impedimento: string | null
}

/** `motivo`: esa carpeta no se puede añadir. `null`: no hay nada que ofrecer. */
export type MiradaCarpeta = PropuestaProyecto | { nombre: string; motivo: string } | null

export const MAX_LARGO_MOTIVO = 300

const enUnaLinea = (valor: unknown): valor is string =>
  typeof valor === 'string' && valor !== '' && valor.length <= MAX_LARGO_MOTIVO && !/[\p{Cc}\p{Zl}\p{Zp}]/u.test(valor)

export function esMiradaCarpeta(valor: unknown): valor is MiradaCarpeta {
  if (valor === null) return true
  if (typeof valor !== 'object') return false
  const { nombre, motivo, proyecto, huella, impedimento } = valor as Record<string, unknown>
  if (proyecto === undefined) return enUnaLinea(nombre) && enUnaLinea(motivo)
  return (
    esListaDeProyectos([proyecto]) &&
    typeof huella === 'string' &&
    /^[a-f0-9]{64}$/.test(huella) &&
    (impedimento === null || enUnaLinea(impedimento))
  )
}

/** Como se escribe en el archivo: sin los campos que ya valen por defecto. */
export function paraEscribir({ id, nombre, carpeta, procesos, verificar }: ProyectoConfig): Record<string, unknown> {
  return {
    id,
    nombre,
    carpeta,
    procesos: procesos.map(({ id, nombre, agente, comando }) =>
      agente === null ? { id, nombre, comando } : { id, nombre, agente },
    ),
    ...(verificar !== undefined && { verificar }),
  }
}
