import {
  MAX_BYTES_ARRANQUE,
  textoDeArranque,
  type AgenteConfig,
  type ProcesoConfig,
  type ProyectoConfig,
} from '../shared/config-tipos.js'

/** Un agente configurado para seguir otra conversación no recibe encargo: ya tiene de qué hablar. */
function continuaOtra({ integracion, argumentos }: AgenteConfig): boolean {
  return integracion === 'codex'
    ? argumentos.includes('resume')
    : argumentos.some((argumento) => /^(?:-[rc]|--(?:resume|continue)(?:=.*)?)$/.test(argumento))
}

/**
 * El encargo con el que se abre un agente de un proyecto: el global y, tras una
 * línea en blanco, el del proyecto. `null` = se abre sin informe.
 */
export function arranqueDeProceso(
  global: string | null,
  proyecto: ProyectoConfig,
  proceso: ProcesoConfig,
  agentes: readonly AgenteConfig[],
  home: string,
): string | null {
  const agente = agentes.find(({ id }) => id === proceso.agente)
  if (agente === undefined || agente.integracion === 'ninguna' || continuaOtra(agente)) return null
  return textoDeArranque(global, proyecto, home)
}

export function cabeArranque(arranque: string): boolean {
  return new TextEncoder().encode(arranque).byteLength <= MAX_BYTES_ARRANQUE
}
