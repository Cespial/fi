import { dirname } from 'node:path'
import { parentPort, workerData } from 'node:worker_threads'
import { MAX_HALLADAS, type ConversacionHallada, type TandaConversaciones } from '../../shared/conversaciones.js'
import { buscarConversaciones, type Hallazgo } from './busqueda.js'
import { crearIndice } from './indice.js'

/** Lo que recibe este hilo al nacer. */
export interface DatosTrabajador {
  indice: string
  /** `porDefecto: false`: hay que decírselo a la CLI al reanudar. */
  claude: { carpeta: string; porDefecto: boolean }
  codex: { carpeta: string; porDefecto: boolean }
  /** Donde se buscan las demás cuentas de Claude. */
  cuentas: string
}

export interface Peticion {
  n: number
  /** Vacía: solo prepararse. `null`: dejar lo que se esté haciendo. */
  consulta: string | null
  carpeta: string | null
  /** Los encargos con que fi abre los agentes, ya en una línea. */
  arranques: readonly string[]
}

const PLAZO_MS = 5_000
/** La primera sale en cuanto llega; las demás, agrupadas. */
const AGRUPAR_MS = 50

const { indice: ruta, claude, codex, cuentas } = workerData as DatosTrabajador
const indice = crearIndice(ruta, { claude: claude.carpeta, codex: codex.carpeta, cuentas }, (encargo) =>
  arranques.has(encargo),
)
let arranques: ReadonlySet<string> = new Set()
let ultima = 0

function paraPintar({ conversacion, trozo }: Hallazgo): ConversacionHallada {
  const { id, agente, carpeta, fecha, titulo, encargo } = conversacion
  // `<cuenta>/projects/<proyecto>/<id>.jsonl`
  const suya = agente === 'claude' ? dirname(dirname(dirname(conversacion.ruta))) : codex.carpeta
  const origen = agente === 'claude' ? claude : codex
  const configDir = origen.porDefecto && suya === origen.carpeta ? null : suya
  return { id, agente, carpeta, fecha, titulo: encargo ?? titulo!, trozo, configDir }
}

async function atender({ n, consulta, carpeta }: Peticion): Promise<void> {
  const vigente = () => n === ultima
  if (consulta === null) return
  let halladas: ConversacionHallada[] = []
  let espera: ReturnType<typeof setTimeout> | undefined
  const enviar = (fin: TandaConversaciones['fin']) => {
    clearTimeout(espera)
    espera = undefined
    if (vigente()) parentPort!.postMessage({ n, halladas, fin } satisfies TandaConversaciones)
    halladas = []
  }
  let primera = true
  const fin = await buscarConversaciones(indice, {
    consulta,
    carpeta,
    vigente,
    maximo: MAX_HALLADAS,
    plazoMs: PLAZO_MS,
    alHallar: (hallazgo) => {
      halladas.push(paraPintar(hallazgo))
      espera ??= setTimeout(() => enviar(null), primera ? 0 : AGRUPAR_MS)
      primera = false
    },
  })
  enviar(fin)
  await indice.alDia()
  // Con la primera letra ya se va leyendo lo que las siguientes van a buscar.
  await indice.preparar(vigente, consulta.trim() !== '')
}

parentPort!.on('message', (peticion: Peticion) => {
  ultima = peticion.n
  arranques = new Set(peticion.arranques)
  void atender(peticion)
})
