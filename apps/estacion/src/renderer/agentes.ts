import { argumentosDeApertura, esRemoto } from '@estacion/protocol/proyectos'
import type { AgenteConfig, IntegracionAgente } from '../shared/config-tipos.js'

export interface Lanzamiento {
  agente: AgenteConfig
  modelo: string | null
}

/**
 * Lo que fi escribía tras el comando antes de que la integración la añadiera la
 * terminal. Solo sirve para reconocer las terminales abiertas así.
 */
const ANADIDO_ANTERIOR: Record<IntegracionAgente, string> = {
  claude: ' --settings "$FI_CLAUDE_SETTINGS"',
  codex: ' -c tui.notifications=true -c tui.notification_method=osc9 -c tui.notification_condition=always',
  grok: '',
  ninguna: '',
}

export function citar(parte: string): string {
  // Entre comillas el shell no expande `~`: el inicial queda fuera.
  if (parte.startsWith('~/')) return parte === '~/' ? parte : `~/${citar(parte.slice(2))}`
  return /^[A-Za-z0-9._:/=@%+-]+$/.test(parte) ? parte : `'${parte.replaceAll("'", "'\\''")}'`
}

/** Línea que fi escribe en el shell del usuario para abrir el agente. La integración la añade el daemon. */
export function comandoDeAgente(agente: AgenteConfig, modelo: string | null): string {
  const deModelo = modelo !== null && agente.flagModelo !== null ? [agente.flagModelo, modelo] : []
  return [agente.comando, ...argumentosDeApertura(agente), ...deModelo].map(citar).join(' ')
}

/**
 * La línea que reanuda una conversación. Vive en la carpeta de datos de su
 * cuenta (`configDir`; `null` = la de siempre) y una envoltura del agente
 * (`cca auto`) puede elegir otra, donde no está: la línea configurada solo se
 * usa si llama a la CLI directamente.
 */
export function lineaParaReanudar(
  cli: 'claude' | 'codex',
  agente: AgenteConfig | undefined,
  ref: string,
  configDir: string | null,
): string {
  const directo = agente?.comando.split('/').at(-1) === cli
  const remoto = agente !== undefined && esRemoto(agente) ? ' --remote-control' : ''
  const base = directo ? comandoDeAgente(agente, null) : `${cli}${remoto}`
  const variable = cli === 'claude' ? 'CLAUDE_CONFIG_DIR' : 'CODEX_HOME'
  const donde = configDir === null ? '' : `${variable}=${citar(configDir)} `
  return `${donde}${base} ${cli === 'claude' ? '--resume' : 'resume'} ${ref}`
}

/** Si `command` es la línea de ese agente, también en su forma anterior. */
export function esComandoDeAgente(command: string | null, agente: AgenteConfig, modelo: string | null): boolean {
  const linea = comandoDeAgente(agente, modelo)
  return command === linea || command === linea + ANADIDO_ANTERIOR[agente.integracion]
}

/**
 * Reconoce un comando SOLO si es exactamente lo que `comandoDeAgente` genera
 * con la configuración actual. No interpreta lo que teclee el usuario: la barra
 * de estado no debe afirmar un agente o un modelo que fi no pidió.
 */
export function lanzamientoDeComando(command: string | null, agentes: readonly AgenteConfig[]): Lanzamiento | null {
  for (const agente of agentes) {
    for (const modelo of [null, ...(agente.flagModelo === null ? [] : agente.modelos)]) {
      if (esComandoDeAgente(command, agente, modelo)) return { agente, modelo }
    }
  }
  return null
}

/** Un agente escrito por fi en el prompt de una terminal ya abierta (⌘↵). */
export interface LanzamientoAqui extends Lanzamiento {
  /** Comandos terminados en esa terminal al lanzarlo: mientras no haya uno más, el agente sigue. */
  cerrados: number
}

/**
 * El agente que corre en una terminal, o null si no lo lanzó fi o ya salió. Se
 * cuenta por comandos terminados y no por «está en el prompt»: recién escrita la
 * línea, la terminal sigue en el prompt hasta que el shell arranca la CLI.
 */
export function lanzamientoEnCurso(
  command: string | null,
  agentes: readonly AgenteConfig[],
  aqui: LanzamientoAqui | undefined,
  cerrados: number,
): Lanzamiento | null {
  if (aqui !== undefined && cerrados <= aqui.cerrados) return aqui
  return cerrados === 0 ? lanzamientoDeComando(command, agentes) : null
}
