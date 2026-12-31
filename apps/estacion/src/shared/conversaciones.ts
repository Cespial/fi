export type AgenteConversacion = 'claude' | 'codex'

/** Una conversación guardada que coincide con lo buscado. Todo su texto viene de archivos: es para pintar, nunca para ejecutar. */
export interface ConversacionHallada {
  id: string
  agente: AgenteConversacion
  /** Donde se tuvo. Puede no existir ya. */
  carpeta: string
  /** ms epoch del último mensaje */
  fecha: number
  /** El primer encargo o, si no se pudo leer, el título. */
  titulo: string
  /** Lo que rodea a la coincidencia; `null` si está en el propio título o en el nombre de la carpeta. */
  trozo: string | null
  /** La carpeta de datos de la CLI (`CLAUDE_CONFIG_DIR`, `CODEX_HOME`), si no es la suya por defecto. */
  configDir: string | null
}

export interface TandaConversaciones {
  /** El de la búsqueda que responde. */
  n: number
  halladas: ConversacionHallada[]
  /** `null`: sigue buscando. `parcial`: paró por un tope. */
  fin: 'completa' | 'parcial' | null
}

export const MAX_CONSULTA = 256
export const MAX_HALLADAS = 40
export const MAX_TITULO = 160
export const MAX_TROZO = 200

const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/
/** El id acaba en una línea de shell: solo un UUID. */
export const esIdConversacion = (valor: unknown): valor is string => typeof valor === 'string' && UUID.test(valor)

const enUnaLinea = (valor: unknown, maximo: number): valor is string =>
  typeof valor === 'string' && valor.length <= maximo && !/[\p{Cc}\p{Zl}\p{Zp}]/u.test(valor)
/** Sin controles: `configDir` se escribe en el prompt. */
export const esCarpetaEscribible = (valor: unknown): valor is string =>
  enUnaLinea(valor, 1_024) && valor.startsWith('/')

function esHallada(valor: unknown): valor is ConversacionHallada {
  if (typeof valor !== 'object' || valor === null) return false
  const { id, agente, carpeta, fecha, titulo, trozo, configDir } = valor as Record<string, unknown>
  return (
    esIdConversacion(id) &&
    (agente === 'claude' || agente === 'codex') &&
    esCarpetaEscribible(carpeta) &&
    Number.isFinite(fecha) &&
    enUnaLinea(titulo, 2 * MAX_TITULO + 2) &&
    (trozo === null || enUnaLinea(trozo, 2 * MAX_TROZO + 4)) &&
    (configDir === null || esCarpetaEscribible(configDir))
  )
}

export function esTandaConversaciones(valor: unknown): valor is TandaConversaciones {
  if (typeof valor !== 'object' || valor === null) return false
  const { n, halladas, fin } = valor as Record<string, unknown>
  return (
    Number.isSafeInteger(n) &&
    Array.isArray(halladas) &&
    halladas.length <= MAX_HALLADAS &&
    halladas.every(esHallada) &&
    (fin === null || fin === 'completa' || fin === 'parcial')
  )
}
