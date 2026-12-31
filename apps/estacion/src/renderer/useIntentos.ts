import { textoParaAgente } from '../shared/pegado-seguro.js'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { EncargoVista, IntentoVista, PlanDeIntentos } from '@estacion/protocol'
import { mensajeErrorEstacion } from '../shared/ipc-seguro.js'
import { citar } from './agentes.js'
import { shortenPath } from './display-name.js'
import { filasDeMesa, type PropsIntentos } from './filas-intentos.js'
import type { FilaAjena } from './filas-mesa.js'

interface Contexto {
  home: string
  /** Una terminal nueva en esa carpeta; `prefill` queda escrito, sin enviar. */
  abrir: (terminal: { cwd: string; command: string | null; prefill?: string }) => void
  irATerminal: (id: string) => void
  /** Muestra la comparación en la franja. */
  abrirComparacion: () => void
  /** Devuelve cómo retirarlo. */
  avisarEnBarra: (texto: string) => () => void
  fallar: (contexto: string, error: unknown) => void
}

type Planeado = { plan: PlanDeIntentos } | { motivo: string }

/** Los encargos del daemon, y lo que se hace con ellos desde la franja. */
export function useIntentos(ctx: Contexto): {
  deIntentos: PropsIntentos
  /** Para la mesa. */
  filas: FilaAjena[]
  /** Encargos que acabaron y nadie ha mirado. */
  porComparar: number
} {
  const { abrir, abrirComparacion, avisarEnBarra, fallar, home, irATerminal } = ctx
  const [encargos, setEncargos] = useState<EncargoVista[] | null>(null)
  useEffect(() => window.estacion.onIntentos(setEncargos), [])
  const [comparado, setComparado] = useState<string | null>(null)
  const [planeado, setPlaneado] = useState<{ proyecto: string; resultado: Planeado } | null>(null)
  const pedido = useRef(0)
  const borradores = useRef(new Map<string, string>())

  const onPlanear = useCallback((proyecto: string) => {
    const este = ++pedido.current
    const llega = (resultado: Planeado) => {
      if (pedido.current === este) setPlaneado({ proyecto, resultado })
    }
    window.estacion.planDeIntentos(proyecto).then(
      (plan) => llega({ plan }),
      (error: unknown) => llega({ motivo: mensajeErrorEstacion(error) }),
    )
  }, [])
  const onComparar = (id: string) => {
    window.estacion.intentosVistos(id)
    setComparado(id)
    abrirComparacion()
  }
  /** Lo último de su copia, ya en su rama; después, `hacer`. */
  const conLoUltimo = (intento: IntentoVista, hacer: (ahora: IntentoVista) => void) => {
    // Casi siempre es un instante; en un repositorio grande, no.
    let quitarAviso = () => {}
    const tarda = setTimeout(() => (quitarAviso = avisarEnBarra('midiendo la copia…')), 500)
    window.estacion
      .revisarIntento(intento.id)
      .finally(() => {
        clearTimeout(tarda)
        quitarAviso()
      })
      .then(hacer, (error: unknown) => fallar('Intentos', error))
  }

  /** El repositorio de fi que tiene la rama de ese intento, citado para el shell. */
  const deFi = ({ repo }: IntentoVista) => citar(shortenPath(repo!, home))

  const deIntentos: PropsIntentos = {
    encargos,
    comparado,
    plan: (proyecto) => (planeado?.proyecto === proyecto ? planeado.resultado : null),
    onPlanear,
    borrador: (proyecto) => borradores.current.get(proyecto) ?? '',
    onBorrador: (proyecto, texto) => void borradores.current.set(proyecto, texto),
    onEmpezar: (proyecto, plan, agentes, encargo) => {
      window.estacion.empezarIntentos(proyecto, plan.huella, agentes, encargo).then(
        () => {
          // Pudo empezar otro mientras tanto.
          if (textoParaAgente(borradores.current.get(proyecto) ?? '').trim() === encargo)
            borradores.current.delete(proyecto)
          avisarEnBarra(agentes.length === 1 ? '1 intento en marcha' : `${agentes.length} intentos en marcha`)
        },
        (error: unknown) => fallar('Encargar', error),
      )
    },
    onComparar,
    onIrATerminal: irATerminal,
    onVerCambios: ({ carpeta, base }, intento) =>
      conLoUltimo(intento, () =>
        // Con tu paginador, y sin nada que el agente haya podido poner a correr.
        abrir({
          cwd: carpeta,
          command: `git --git-dir ${deFi(intento)} diff --no-ext-diff --no-textconv --stat --patch ${base.slice(0, 12)} ${intento.rama!}`,
        }),
      ),
    onQuedarme: ({ carpeta }, intento) =>
      conLoUltimo(intento, ({ commit, marca, rama }) => {
        // Lo que se une es lo que se vio.
        if (commit === null || commit !== intento.commit || marca !== intento.marca) {
          abrirComparacion()
          return fallar('Intentos', new Error('cambió desde que lo miraste; revísalo otra vez'))
        }
        // `-m`: si no, Git escribiría en tu historia la ruta de la carpeta de fi.
        const prefill = `git fetch -q ${deFi(intento)} ${rama!} && git merge --no-ff -m 'Merge ${rama!}' ${commit}`
        abrir({ cwd: carpeta, command: null, prefill })
      }),
    onRevisar: (intento) => conLoUltimo(intento, () => {}),
    onDescartar: ({ id, marca, estado }) => {
      window.estacion
        .descartarIntento(id, estado === 'terminado' ? marca : null)
        .catch((error: unknown) => fallar('Descartar', error))
    },
  }
  const onVisto = (id: string) => window.estacion.intentosVistos(id)
  return {
    deIntentos,
    filas: filasDeMesa(encargos ?? [], { onComparar, onIrATerminal: irATerminal, onVisto }),
    porComparar: useMemo(
      () => (encargos ?? []).filter(({ listo, visto }) => listo !== null && !visto).length,
      [encargos],
    ),
  }
}
