import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from 'react'
import type { SessionInfo } from '@estacion/protocol'
import {
  alternarAmpliado,
  cajas,
  cerrarHoja,
  colocarEsperada,
  dividir,
  enLienzo,
  moverFoco,
  ponerSesion,
  puedeDividir,
  quitarSesion,
  redimensionar,
  sanear,
  type DireccionPanel,
  type Disposicion,
  type EjePanel,
  type Espera,
} from './paneles.js'
import { siguientesMontadas } from './vistas-montadas.js'

const CLAVE = 'fi.disposicion'
const SIN_PANELES: Disposicion = { raiz: null, foco: null }
/** Pasado este tiempo sin la terminal pedida, su sitio se olvida. */
const ESPERA_TERMINAL_MS = 5_000

/** Lo que `SessionInfo` repite de `create`: con ello se reconoce la terminal pedida. */
export type TerminalPedida = Pick<SessionInfo, 'cwd' | 'command'>

interface Estado {
  disposicion: Disposicion
  /** Las terminales que han tenido el foco, de más a menos reciente. */
  recientes: string[]
}

/** La sesión del panel con foco. */
const sesionConFoco = (d: Disposicion): string | null => cajas(d).find(({ hoja }) => hoja === d.foco)?.sesion ?? null

const anteriorDe = ({ disposicion, recientes }: Estado): string | null =>
  recientes.find((id) => id !== sesionConFoco(disposicion)) ?? null

function leerGuardada(): unknown {
  try {
    return JSON.parse(localStorage.getItem(CLAVE) ?? 'null')
  } catch {
    return null
  }
}

/** Qué terminales se ven, en qué panel y cuáles siguen montadas sin verse. */
export function usePaneles(sesiones: readonly SessionInfo[], lienzo: RefObject<HTMLElement | null>) {
  const [estado, setEstado] = useState<Estado>({ disposicion: SIN_PANELES, recientes: [] })
  // Dos cambios seguidos llegan antes del siguiente render (una sesión que
  // aparece y el foco que cambia): cada uno parte del anterior.
  const actual = useRef(estado)
  // `create` no devuelve id: cada terminal pedida espera aquí, en orden, a que aparezca.
  const esperas = useRef<Array<Espera & TerminalPedida & { hasta: number }>>([])
  const pedidas = useRef(0)

  const cambiar = useCallback((por: (d: Disposicion) => Disposicion) => {
    const { disposicion: antes, recientes } = actual.current
    const disposicion = por(antes)
    if (disposicion === antes) return
    const foco = sesionConFoco(disposicion)
    actual.current = {
      disposicion,
      recientes: foco === null || foco === recientes[0] ? recientes : [foco, ...recientes.filter((id) => id !== foco)],
    }
    setEstado(actual.current)
  }, [])

  const { disposicion } = estado
  useEffect(() => {
    // Hasta la primera lista no hay nada propio que guardar.
    if (disposicion === SIN_PANELES) return
    try {
      localStorage.setItem(CLAVE, JSON.stringify(disposicion))
    } catch {
      // Sin sitio: la próxima vez se abre con un solo panel.
    }
  }, [disposicion])

  const pintada = useMemo(() => enLienzo(disposicion), [disposicion])
  const enPantalla = useMemo(() => cajas(pintada).map(({ sesion }) => sesion), [pintada])
  const enPaneles = cajas(disposicion).map(({ sesion }) => sesion)
  const [previas, setPrevias] = useState<string[]>([])
  // En el mismo render: una vista visible no puede esperar a un efecto para
  // montarse. Las que tapa un panel ampliado cuentan: vuelven sin remontarse.
  const montadas = siguientesMontadas(previas, enPaneles, new Set(sesiones.map(({ id }) => id)))
  if (montadas !== previas) setPrevias(montadas)

  const acciones = useMemo(() => {
    const cabe = (d: Disposicion, eje: EjePanel): boolean => {
      const { clientWidth: ancho = 0, clientHeight: alto = 0 } = lienzo.current ?? {}
      return d.foco !== null && puedeDividir(d, d.foco, eje, { ancho, alto })
    }
    const vigentes = () => {
      const ahora = Date.now()
      return esperas.current.filter(({ hasta }) => ahora < hasta)
    }
    return {
      cambiar,
      mostrar: (id: string) => cambiar((d) => ponerSesion(d, id)),

      /** La última terminal que tuvo el foco antes que esta. */
      mostrarAnterior: () => {
        const anterior = anteriorDe(actual.current)
        if (anterior !== null) cambiar((d) => ponerSesion(d, anterior))
      },

      /** La que se ve al arrancar cuando no hay paneles guardados. */
      mostrarSiVacio: (id: string | null) => cambiar((d) => (d.raiz === null && id !== null ? ponerSesion(d, id) : d)),

      /** En un panel nuevo a la derecha si cabe; si no, en el del foco. */
      mostrarAlLado: (id: string) =>
        cambiar((d) => (cabe(d, 'fila') ? dividir(d, d.foco!, 'fila', id) : ponerSesion(d, id))),

      /**
       * Se llama justo antes de cada `create`: guarda el sitio de esa terminal,
       * dividiendo si se dice un eje. `false`: no cabe otro panel. Cuenta con las
       * que ya vienen de camino, como si cada pulsación esperase a la anterior.
       */
      esperar: ({ cwd, command }: TerminalPedida, eje: EjePanel | null = null): boolean => {
        esperas.current = vigentes()
        const d = esperas.current.reduce(
          (antes, una) => colocarEsperada(antes, una, una.id),
          actual.current.disposicion,
        )
        if (eje !== null && !cabe(d, eje)) return false
        const id = `espera-${++pedidas.current}`
        const hasta = Date.now() + ESPERA_TERMINAL_MS
        esperas.current.push({ id, junto: sesionConFoco(d), eje, cwd, command, hasta })
        return true
      },
      olvidarEsperas: () => {
        esperas.current = []
      },

      /** Una terminal recién creada: al sitio que se le guardó o al panel con foco. */
      colocarNueva: ({ id, cwd, command }: SessionInfo) => {
        const enCamino = vigentes()
        const suya = enCamino.find((una) => una.cwd === cwd && una.command === command)
        esperas.current = enCamino
          .filter((una) => una !== suya)
          .map((una) => (una.junto === suya?.id ? { ...una, junto: id } : una))
        cambiar((d) => (suya === undefined ? ponerSesion(d, id) : colocarEsperada(d, suya, id)))
      },

      /** La primera lista: los paneles como se dejaron, con las sesiones que sigan ahí. */
      restaurar: (existentes: ReadonlySet<string>) => cambiar(() => sanear(leerGuardada(), existentes)),

      /** Sesiones que ya no existen: sus paneles se cierran. Si no queda ninguno, `relevo` ocupa el lienzo. */
      conservar: (existentes: ReadonlySet<string>, relevo: string | null) => {
        cambiar((d) => {
          const desaparecidas = cajas(d).filter(({ sesion }) => !existentes.has(sesion))
          const quedan = desaparecidas.reduce((resto, { sesion }) => quitarSesion(resto, sesion), d)
          return quedan.raiz === null && d.raiz !== null && relevo !== null ? ponerSesion(quedan, relevo) : quedan
        })
        const recientes = actual.current.recientes.filter((id) => existentes.has(id))
        if (recientes.length === actual.current.recientes.length) return
        actual.current = { ...actual.current, recientes }
        setEstado(actual.current)
      },

      /** Las acciones del menú y la paleta que solo tocan paneles. `false`: no era una de ellas. */
      alRecibirAccion: (accion: string): boolean => {
        const [, verbo, hacia] = /^(foco|panel-crecer)-(izquierda|derecha|arriba|abajo)$/.exec(accion) ?? []
        if (verbo === 'foco') cambiar((d) => moverFoco(d, hacia as DireccionPanel))
        else if (verbo !== undefined) {
          cambiar((d) => (d.foco === null ? d : redimensionar(d, d.foco, hacia as DireccionPanel)))
        } else if (accion === 'cerrar-panel') cambiar((d) => (d.foco === null ? d : cerrarHoja(d, d.foco)))
        else if (accion === 'ampliar-panel') cambiar(alternarAmpliado)
        else return false
        return true
      },
    }
  }, [cambiar, lienzo])

  return {
    disposicion,
    /** La que se pinta: con un panel ampliado, solo él. */
    pintada,
    ampliado: disposicion.ampliado === true,
    /** Cuántos paneles hay, se vean o no. */
    cuantos: enPaneles.length,
    enPantalla,
    montadas,
    conFoco: sesionConFoco(disposicion),
    anterior: anteriorDe(estado),
    recientes: estado.recientes,
    acciones,
  }
}
