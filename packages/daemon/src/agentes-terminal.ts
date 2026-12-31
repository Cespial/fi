import {
  AGENTES_POR_DEFECTO,
  argumentosDeApertura,
  expandirCarpeta,
  type AgenteConfig,
  type ProyectoConfig,
} from '@estacion/protocol/proyectos'
import { leerConfigEjecutable } from './config-ejecutable.js'

/**
 * Cómo llega la integración a los agentes que corren en una terminal, sin que
 * la línea visible la lleve. En zsh la añaden los envoltorios del shim
 * (`ENVOLTORIOS_ZSH`); en los demás shells, `lineaSinEnvoltorios` al escribirla.
 * Los dos leen `FI_AGENTES`: una línea por agente, `integracion⇥comando⇥argumentos…`.
 */

const BANDERAS_CODEX = '-c tui.notifications=true -c tui.notification_method=osc9 -c tui.notification_condition=always'

interface DeLaConfig {
  agentes: AgenteConfig[]
  proyectos: ProyectoConfig[]
  encabezado: boolean
  claro: boolean
}
const POR_DEFECTO: DeLaConfig = { agentes: AGENTES_POR_DEFECTO, proyectos: [], encabezado: true, claro: false }
/** Por HOME: lo último que se leyó bien. */
const ultimas = new Map<string, DeLaConfig>()

function leerConfig(home: string): DeLaConfig {
  try {
    ultimas.set(home, leerConfigEjecutable(home))
  } catch (error) {
    // Una coma de más mientras se edita no le quita su integración a `cca`; borrar el archivo, sí.
    if (!(error instanceof SyntaxError)) ultimas.delete(home)
  }
  return ultimas.get(home) ?? POR_DEFECTO
}

/** Si esa terminal es la de un proceso `soloLectura`: fi no le escribe nada. */
export function esDeSoloLectura(home: string, cwd: string, command: string | null): boolean {
  if (command === null) return false
  const { agentes, proyectos } = leerConfig(home)
  return proyectos
    .filter(({ carpeta }) => expandirCarpeta(carpeta, home) === cwd)
    .flatMap(({ procesos }) => procesos)
    .some(({ soloLectura, comando, agente }) => {
      const suyo = comando ?? agentes.find(({ id }) => id === agente)?.comando
      return soloLectura && (command === suyo || (comando === null && command.startsWith(`${suyo} `)))
    })
}

/**
 * Va como argumento suelto: las dos CLI tomarían un guion inicial por una opción
 * y una sola palabra por un subcomando. Con un espacio delante no es ni lo uno ni lo otro.
 */
function comoEncargo(texto: string): string {
  return texto.startsWith('-') || /^[a-z0-9-]+$/.test(texto) ? ` ${texto}` : texto
}

/**
 * Lo que la configuración pone en el entorno de una terminal. Se lee al abrir
 * cada una: cambia sin reiniciar el daemon. `claude` y `codex` van siempre en
 * `FI_AGENTES`, salvo que su propio agente diga `ninguna`. `conEncabezado`:
 * es la que abre la ventana al arrancar, y el shim la empieza con la línea de fi.
 * `arranque`: el encargo para el primer agente que corra en ella.
 */
export function entornoDeTerminal(home: string, conEncabezado: boolean, arranque?: string): Record<string, string> {
  const { agentes, encabezado, claro } = leerConfig(home)
  const propios = ['claude', 'codex']
    .filter((cli) => !agentes.some(({ id, integracion }) => id === cli && integracion === 'ninguna'))
    .map((cli) => [cli, cli])
  const configurados = agentes
    .filter(({ integracion }) => integracion !== 'ninguna')
    .flatMap((agente) =>
      // Uno remoto, como lo abre fi y como lo teclea el usuario.
      [argumentosDeApertura(agente), agente.argumentos].map((argumentos) => [
        agente.integracion,
        agente.comando,
        ...argumentos,
      ]),
    )
  // El más específico primero: gana el primero que encaje. Ningún campo admite controles.
  const lineas = [...configurados, ...propios].sort((a, b) => b.length - a.length).map((campos) => campos.join('\t'))
  return {
    FI_AGENTES: [...new Set(lineas)].join('\n'),
    ...(claro && { FI_TEMA: 'claro' }),
    ...(conEncabezado && encabezado && { FI_ENCABEZADO: '1' }),
    ...(arranque !== undefined && { FI_ARRANQUE: comoEncargo(arranque) }),
  }
}

/**
 * Funciones de zsh que se instalan tras los archivos del usuario. Una palabra
 * suelta en minúsculas tras el agente se toma por un subcomando (`claude mcp`,
 * `codex login`) y no recibe banderas: cada versión de las CLI trae otros, y
 * equivocarse solo cuesta los estados de esa vez.
 *
 * `FI_ARRANQUE` llega sin exportar (lo hace el `.zshenv` del shim) y caduca en el
 * prompt que sigue al primer comando. Lo gasta la primera ejecución que no sea un subcomando, y
 * solo lo recibe si la línea no pide otra cosa (`--resume`, un encargo propio).
 */
export const ENVOLTORIOS_ZSH = `
_fi_agente() {
  local cli=$1 linea siguiente
  local -a campos anadido encargo
  integer fijos
  shift
  for linea in "\${(@f)FI_AGENTES}"; do
    campos=("\${(@ps:\\t:)linea}")
    campos=("\${(@)campos/#\\~\\//$HOME/}")
    (( fijos = $#campos - 2 ))
    [[ $campos[2] == "$cli" && "\${(pj:\\t:)@[1,fijos]}" == "\${(pj:\\t:)campos[3,-1]}" ]] || continue
    siguiente=\${@[fijos+1]-}
    if [[ $siguiente != [a-z]* || $siguiente == *[^a-z0-9-]* || "$campos[1] $siguiente" == 'codex resume' ]]; then
      case $campos[1] in
        claude) [[ -z \${FI_CLAUDE_SETTINGS-} || -n \${(M)@:#--settings(|=*)} ]] || anadido=(--settings "$FI_CLAUDE_SETTINGS") ;;
        codex) anadido=(${BANDERAS_CODEX}) ;;
      esac
      if [[ -n \${FI_ARRANQUE-} ]]; then
        (( $# > fijos )) || encargo=("$FI_ARRANQUE")
        # \`--remote-control\` toma por nombre la palabra que le siga.
        [[ -n $encargo && $#anadido == 0 && \${@[fijos]-} == --remote-control ]] && encargo=(-- "$FI_ARRANQUE")
        unset FI_ARRANQUE
      fi
    fi
    set -- "\${(@)@[1,fijos]}" "\${(@)anadido}" "\${(@)@[fijos+1,-1]}" "\${(@)encargo}"
    break
  done
  command "$cli" "$@"
}
_fi_envolver() {
  local linea cli
  for linea in "\${(@f)FI_AGENTES-}"; do
    cli=\${\${(ps:\\t:)linea}[2]/#\\~\\//$HOME/}
    # Ni se pisa una función del usuario ni se tapa el «command not found» de lo que no está instalado.
    if [[ -n $cli ]] && (( ! \${+functions[$cli]} )) && whence -p -- "$cli" >/dev/null; then
      functions[$cli]="_fi_agente \${(qq)cli} \\"\\$@\\""
    fi
  done
  if [[ -n \${FI_BUCLE-} ]] && (( ! \${+functions[fi-bucle]} )); then
    functions[fi-bucle]='command "$FI_BUCLE" "$@"'
  fi
}
`

/** Lo que `citar` del renderer deja escrito: palabras sin nada que el shell interprete, salvo comillas simples. */
const PALABRA = String.raw`(?:[\w.:/=@%+~-]|'[^']*'|\\')+`
const LINEA_SIMPLE = new RegExp(`^${PALABRA}(?: ${PALABRA})*$`)

/**
 * Para un shell sin envoltorios (bash, fish, un zsh cuyo `.zshenv` movió
 * `ZDOTDIR`): la línea que escribe fi lleva la integración a la vista, y el
 * encargo como `"$FI_ARRANQUE"`: el shell lo entrega entero y sin interpretarlo.
 * Lo que no sea una línea simple de un agente conocido queda igual.
 */
export function lineaSinEnvoltorios(linea: string, entorno: Readonly<Record<string, string | undefined>>): string {
  const { FI_AGENTES = '', FI_ARRANQUE, FI_BUCLE, FI_CLAUDE_SETTINGS } = entorno
  if (FI_BUCLE !== undefined && linea.startsWith('fi-bucle ')) return linea.replace('fi-bucle', '"$FI_BUCLE"')
  if (!LINEA_SIMPLE.test(linea)) return linea
  const palabras = linea.match(new RegExp(PALABRA, 'g'))!
  const valores = palabras.map((palabra) => palabra.replace(/'([^']*)'|\\'/g, (_, texto?: string) => texto ?? "'"))
  const inicio = palabras.findIndex((palabra) => !/^[A-Za-z_]\w*=/.test(palabra))
  if (inicio === -1) return linea
  for (const deAgente of FI_AGENTES.split('\n')) {
    const [integracion, ...campos] = deAgente.split('\t')
    if (!campos.every((campo, indice) => valores[inicio + indice] === campo)) continue
    const fin = inicio + campos.length
    const siguiente = valores[fin] ?? ''
    if (/^[a-z][a-z0-9-]*$/.test(siguiente) && `${integracion} ${siguiente}` !== 'codex resume') return linea
    const anadido: string[] = []
    if (integracion === 'codex') anadido.push(BANDERAS_CODEX)
    else if (
      integracion === 'claude' &&
      FI_CLAUDE_SETTINGS !== undefined &&
      !valores.some((valor) => /^--settings(?:=|$)/.test(valor))
    ) {
      anadido.push('--settings "$FI_CLAUDE_SETTINGS"')
    }
    if (FI_ARRANQUE !== undefined && palabras.length === fin) {
      if (anadido.length === 0 && valores[fin - 1] === '--remote-control') anadido.push('--')
      anadido.push('"$FI_ARRANQUE"')
    }
    return [...palabras.slice(0, fin), ...anadido, ...palabras.slice(fin)].join(' ')
  }
  return linea
}
