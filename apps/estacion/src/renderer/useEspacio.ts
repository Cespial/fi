import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { SessionAttention, SessionInfo } from '@estacion/protocol'
import type { AgenteConfig } from '../shared/config-tipos.js'
import { MAX_ORIGENES } from '../shared/ipc-seguro.js'
import { alRecibirAccion } from './acciones.js'
import { cambiaLaLinea } from './atajos-teclado.js'
import { lanzamientoEnCurso, type LanzamientoAqui } from './agentes.js'
import { alCambiarBloques, anotarIntacta, anotarLineaEnviada, esIntacta, leerBloques } from './bloques-store.js'
import {
  aclararCodex,
  crearGuardado,
  escribirEspacio,
  leerEspacio,
  loQueCorria,
  MAX_TERMINALES_GUARDADAS,
  planDeRestauracion,
  type PlanDeRestauracion,
  type TerminalGuardada,
} from './espacio-guardado.js'
import { esDeIntento } from './filas-intentos.js'
import { groupSessions } from './group-sessions.js'
import { cajas, reasignarSesiones, sanear, type Disposicion } from './paneles.js'
import {
  alEnviarLinea,
  conOrigen,
  esReanudable,
  lineaEscrita,
  guardarReabiertas,
  leerReabiertas,
  type Reabierta,
  type Reabiertas,
} from './reabiertas.js'
import type { Vuelta } from './TerminarActualizacionDialog.js'

/** Si alguna terminal no llega a abrirse, se sigue con las que haya. */
const ESPERA_REAPERTURA_MS = 10_000
/** Una carpeta que no responde (un disco de red colgado) cuenta como si no existiera. */
const ESPERA_CARPETA_MS = 2_000
/** Un apagado del Mac se puede cancelar: pasado este tiempo se vuelve a guardar. */
const ESPERA_DESHIELO_MS = 60_000

export interface ContextoEspacio {
  sesiones: readonly SessionInfo[]
  home: string
  estados: readonly SessionAttention[] | null
  agentes: readonly AgenteConfig[]
  /** Agentes que fi escribió en el prompt de una terminal ya abierta. */
  lanzamientos: ReadonlyMap<string, LanzamientoAqui>
  disposicion: Disposicion
  /** Las que tienen una vista enganchada al daemon; a las demás no les llega lo que fi escriba. */
  montadas: readonly string[]
  /** Se envió la línea de un agente que se dejó escrita. */
  alLanzar: (id: string, lanzamiento: LanzamientoAqui) => void
  /** Las que se reabrieron ya están ahí; con `reabiertas` vacía no se abrió ninguna. */
  alReabrir: (resultado: { reabiertas: string[]; disposicion: Disposicion; mensaje: string }) => void
}

interface Reapertura {
  plan: PlanDeRestauracion
  /** Por carpeta y en orden: `create` no devuelve id, así que se emparejan por orden de llegada. */
  colas: Map<string, TerminalGuardada[]>
  /** id guardado → id nuevo */
  mapa: Map<string, string>
  sinCarpeta: number
  /** El daemon admite `prefill`: las líneas quedan en el prompt. */
  escritas: boolean
  /** No se escribió nada porque la ventana estaba en uso: se retoman desde la paleta. */
  enUso: boolean
  /** Carpetas donde el usuario abrió otra terminal mientras tanto: no se sabe cuál es cuál. */
  dudosas: Set<string>
  /** id nuevo → carpeta en la que se creó */
  carpetas: Map<string, string>
  plazo: ReturnType<typeof setTimeout> | undefined
}

function mensajeDeReapertura({ plan, mapa, sinCarpeta, escritas, enUso }: Reapertura): string {
  const contar = (n: number, una: string, varias: string) => `${n} ${n === 1 ? una : varias}`
  const conComandos = plan.terminales.some(({ prefill }) => prefill !== null)
  return [
    contar(mapa.size, 'reabierta', 'reabiertas'),
    conComandos &&
      (enUso && plan.terminales.some(({ reanuda }) => reanuda)
        ? '⌘K, reanudar agentes'
        : escritas
          ? '↵ ejecuta lo escrito'
          : '⌘K, reanudar agente'),
    sinCarpeta > 0 && contar(sinCarpeta, 'carpeta ya no existe', 'carpetas ya no existen'),
    plan.omitidas > 0 && `${plan.omitidas} sin reabrir (máx. ${MAX_TERMINALES_GUARDADAS})`,
  ]
    .filter(Boolean)
    .join(' · ')
}

async function existe(carpeta: string): Promise<boolean> {
  let espera: ReturnType<typeof setTimeout> | undefined
  const respuesta = window.estacion.carpetasQueExisten([carpeta]).then(
    (existentes) => existentes.includes(carpeta),
    // Sin respuesta de main no se sabe: se intenta en ella.
    () => true,
  )
  const plazo = new Promise<boolean>((resolver) => {
    espera = setTimeout(() => resolver(false), ESPERA_CARPETA_MS)
  })
  return Promise.race([respuesta, plazo]).finally(() => clearTimeout(espera))
}

/**
 * Guarda qué terminales hay, dónde y qué corre en ellas, y las reabre cuando el
 * daemon vuelve vacío (el Mac se reinició). Nunca ejecuta nada.
 */
export function useEspacio(contexto: ContextoEspacio) {
  const actual = useRef(contexto)
  useLayoutEffect(() => {
    actual.current = contexto
  })

  const [inicial] = useState(() => crearGuardado(escribirEspacio))
  const guardado = useRef(inicial)
  const reapertura = useRef<Reapertura | null>(null)
  // Entre una desconexión y la siguiente lista no se guarda: faltan los estados
  // y se perdería qué conversación había en cada terminal.
  const alDia = useRef(false)
  // fi está cerrando el daemon (terminar la actualización): nadie está tecleando en una terminal.
  const congelado = useRef(false)
  const [reabiertas, setReabiertas] = useState<Reabiertas>(new Map())
  const reabiertasRef = useRef(reabiertas)
  const cambiarReabiertas = useCallback((siguientes: Reabiertas) => {
    reabiertasRef.current = siguientes
    setReabiertas(siguientes)
    guardarReabiertas(siguientes)
  }, [])
  const anotarReabierta = useCallback(
    (id: string, cambios: Partial<Reabierta>) => {
      const previa = reabiertasRef.current.get(id)
      if (previa === undefined) return
      cambiarReabiertas(new Map(reabiertasRef.current).set(id, { ...previa, ...cambios }))
    },
    [cambiarReabiertas],
  )
  /** Pedidas con su línea escrita: `create` no devuelve id. */
  const pedidas = useRef<Array<{ cwd: string; reabierta: Reabierta; hasta: number }>>([])
  /** Esperan a engancharse para recibir su Enter. */
  const porEnviar = useRef(new Set<string>())

  /** Lo que se reabriría si el daemon muriera ahora. */
  const loQueHay = useCallback((): TerminalGuardada[] => {
    const { sesiones, home, estados, agentes, lanzamientos } = actual.current
    const terminales = groupSessions([...sesiones], home)
      .flatMap((grupo) => grupo.sessions)
      // Un intento corre una sola vez: su línea, escrita tras un reinicio, no serviría.
      .filter((sesion) => sesion.alive && !esDeIntento(sesion))
      .map((cruda): TerminalGuardada => {
        const { id, liveCwd: carpeta, name: nombre } = cruda
        const reabierta = reabiertasRef.current.get(id)
        // Lo escrito al reabrir sigue ahí hasta que se envíe algo: otro reinicio no debe perderlo.
        if (reabierta !== undefined && reabierta.fase !== 'enviada') {
          const { prefill, reanuda, agente, origen } = reabierta
          return { id, carpeta, nombre, prefill, reanuda, agente, origen }
        }
        const sesion = conOrigen(cruda, reabiertasRef.current)
        const cerrados = leerBloques(id)?.cerrados ?? 0
        const lanzamiento = lanzamientoEnCurso(sesion.command, agentes, lanzamientos.get(id), cerrados)
        const atencion = estados?.find((estado) => estado.id === id) ?? null
        return { id, carpeta, nombre, ...loQueCorria({ sesion, lanzamiento, atencion, cerrados }) }
      })
    return aclararCodex(terminales)
  }, [])

  const guardar = useCallback(() => {
    if (!alDia.current || reapertura.current !== null) return
    guardado.current.actualizar(loQueHay(), actual.current.disposicion)
  }, [loQueHay])

  const { sesiones, estados, agentes, lanzamientos, disposicion } = contexto
  useEffect(() => {
    window.estacion.origenes(
      [...reabiertas].flatMap(([id, { origen }]) => (origen === null ? [] : [{ id, ...origen }])).slice(-MAX_ORIGENES),
    )
  }, [reabiertas])

  useEffect(guardar, [guardar, sesiones, estados, agentes, lanzamientos, disposicion, reabiertas])
  useEffect(() => {
    /** Las reabiertas en las que se acaba de enviar la primera línea. */
    const revisarEnviadas = () => {
      const ctx = actual.current
      for (const [id, previa] of reabiertasRef.current) {
        const sesion = ctx.sesiones.find((una) => una.id === id)
        if (previa.fase === 'enviada' || esIntacta(id) || sesion === undefined) continue
        const atencion = ctx.estados?.find((estado) => estado.id === id) ?? null
        const { reabierta, lanzamiento } = alEnviarLinea(previa, sesion, atencion, ctx.agentes, Date.now())
        anotarReabierta(id, reabierta)
        if (lanzamiento !== null) ctx.alLanzar(id, { ...lanzamiento, cerrados: leerBloques(id)?.cerrados ?? 0 })
      }
    }
    return alCambiarBloques(() => {
      revisarEnviadas()
      guardar()
    })
  }, [anotarReabierta, guardar])

  const enviar = useCallback(
    (id: string) => {
      const reabierta = reabiertasRef.current.get(id)
      if (reabierta?.fase === 'limpia') {
        anotarReabierta(id, { fase: 'escrita', tocada: false })
        // Ctrl+U primero: puede haber algo a medio teclear.
        window.estacion.input(id, `\x15${reabierta.prefill}\r`)
      } else window.estacion.input(id, '\r')
      anotarLineaEnviada(id)
    },
    [anotarReabierta],
  )

  /**
   * El daemon aún no ha escrito la línea de esa reabierta. Lo que se teclee
   * mientras se descarta: iría detrás de ella, y un Enter ejecutaría las dos.
   */
  const esperaSuLinea = useCallback((id: string): boolean => {
    const { sesiones: todas, estados: deAhora } = actual.current
    const sesion = todas.find((una) => una.id === id)
    if (reabiertasRef.current.get(id)?.fase !== 'escrita' || sesion?.alive !== true) return false
    return !lineaEscrita(sesion, deAhora?.find((estado) => estado.id === id) ?? null, Date.now())
  }, [])

  /** Al menor cambio, la línea deja de ser la que fi escribió. */
  const tocar = useCallback(
    (id: string | undefined) => {
      const reabierta = id === undefined ? undefined : reabiertasRef.current.get(id)
      if (reabierta === undefined || reabierta.fase === 'enviada' || reabierta.tocada || esperaSuLinea(id!)) return
      anotarReabierta(id!, { tocada: true })
    },
    [anotarReabierta, esperaSuLinea],
  )

  useEffect(() => {
    // Todo lo que se teclea pasa antes por aquí.
    const alEscribir = (evento: Event) => {
      if (!(evento.target instanceof Element) || evento.target.closest('.terminal-host') === null) return
      if (evento instanceof KeyboardEvent && !cambiaLaLinea(evento)) return
      // La de debajo del ratón al soltar algo puede no ser la del foco.
      tocar(evento.target.closest<HTMLElement>('[data-sesion]')?.dataset.sesion)
    }
    const eventos = ['keydown', 'input', 'paste', 'drop', 'compositionstart']
    for (const evento of eventos) window.addEventListener(evento, alEscribir, true)
    const offPegar = alRecibirAccion((accion) => {
      const { disposicion: d } = actual.current
      if (accion === 'pegar') tocar(cajas(d).find(({ hoja }) => hoja === d.foco)?.sesion)
    })
    const offEnganchada = window.estacion.onAttached((id, _pantalla, generacion) => {
      if (!porEnviar.current.delete(id)) return
      // Si entre medias se montó su vista, el enganche ya es de ella.
      const ajena = actual.current.montadas.includes(id)
      if (!ajena) window.estacion.attachedAck(id, generacion)
      enviar(id)
      if (!ajena) window.estacion.detach(id)
    })
    return () => {
      for (const evento of eventos) window.removeEventListener(evento, alEscribir, true)
      offPegar()
      offEnganchada()
    }
  }, [enviar, tocar])

  /** Escribe ya lo pendiente y sigue desde cero con lo que haya. */
  const renovar = useCallback(() => {
    guardado.current.congelar()
    guardado.current = crearGuardado(escribirEspacio)
    congelado.current = false
  }, [])

  useEffect(() => {
    let deshielo: ReturnType<typeof setTimeout> | undefined
    const congelar = () => guardado.current.congelar()
    const offAccion = alRecibirAccion((accion) => {
      if (accion !== 'congelar-espacio') return
      congelar()
      congelado.current = true
      clearTimeout(deshielo)
      deshielo = setTimeout(() => {
        renovar()
        guardar()
      }, ESPERA_DESHIELO_MS)
    })
    const offStatus = window.estacion.onStatus((status) => {
      if (status === 'disconnected') alDia.current = false
    })
    // Al cerrar la ventana, la acción de main puede no llegar a tiempo.
    window.addEventListener('beforeunload', congelar)
    return () => {
      offAccion()
      offStatus()
      clearTimeout(deshielo)
      clearTimeout(reapertura.current?.plazo)
      window.removeEventListener('beforeunload', congelar)
    }
  }, [guardar, renovar])

  const terminar = useCallback(() => {
    const hecha = reapertura.current
    if (hecha === null) return
    clearTimeout(hecha.plazo)
    reapertura.current = null
    const { plan, mapa, colas, dudosas, carpetas } = hecha
    for (const [cwd, faltan] of colas) if (faltan.length > 0) dudosas.add(cwd)
    // Se emparejan por orden: si falta o sobra una, puede estar escrita la línea de otra.
    const sinDudas = new Map(reabiertasRef.current)
    for (const [id, cwd] of carpetas) {
      const reabierta = sinDudas.get(id)
      if (reabierta && dudosas.has(cwd)) sinDudas.set(id, { ...reabierta, tocada: true })
    }
    cambiarReabiertas(sinDudas)
    for (const { id, nombre } of plan.terminales) {
      const nueva = mapa.get(id)
      if (nueva !== undefined && nombre !== null) window.estacion.rename(nueva, nombre)
    }
    const guardadas = new Set(plan.terminales.map(({ id }) => id))
    actual.current.alReabrir({
      reabiertas: [...mapa.values()],
      disposicion: reasignarSesiones(sanear(plan.disposicion, guardadas), mapa),
      mensaje: mensajeDeReapertura(hecha),
    })
  }, [cambiarReabiertas])

  const reabrir = useCallback(
    async (plan: PlanDeRestauracion, enUso: boolean) => {
      const esta: Reapertura = {
        plan,
        colas: new Map(),
        mapa: new Map(),
        sinCarpeta: 0,
        escritas: false,
        enUso: false,
        dudosas: new Set(),
        carpetas: new Map(),
        plazo: setTimeout(terminar, ESPERA_REAPERTURA_MS),
      }
      reapertura.current = esta
      const carpetas = [...new Set(plan.terminales.map(({ carpeta }) => carpeta))]
      const comprobadas = await Promise.all(carpetas.map(existe))
      const existentes = new Set(carpetas.filter((_carpeta, indice) => comprobadas[indice]))
      // Mientras tanto pudo caerse la conexión otra vez.
      if (reapertura.current !== esta) return
      const { home, estados: deAhora } = actual.current
      esta.escritas = deAhora !== null && !enUso
      esta.enUso = deAhora !== null && enUso
      esta.sinCarpeta = carpetas.length - existentes.size
      for (const terminal of plan.terminales) {
        const cwd = existentes.has(terminal.carpeta) ? terminal.carpeta : home
        esta.colas.set(cwd, [...(esta.colas.get(cwd) ?? []), terminal])
        const escrito = terminal.prefill !== null && esta.escritas ? { prefill: terminal.prefill } : {}
        window.estacion.create({ cwd, command: null, cols: 80, rows: 24, ...escrito })
      }
    },
    [terminar],
  )

  const espacio = useMemo(() => {
    const reanudables = (): Array<{ id: string; comando: string }> => {
      const { sesiones: todas, estados: deAhora } = actual.current
      return todas.flatMap((sesion) => {
        const reabierta = reabiertasRef.current.get(sesion.id)
        const atencion = deAhora?.find(({ id }) => id === sesion.id) ?? null
        const vale = reabierta !== undefined && esIntacta(sesion.id) && esReanudable(reabierta, sesion, atencion)
        return vale ? [{ id: sesion.id, comando: reabierta.prefill! }] : []
      })
    }
    return {
      /**
       * La primera lista tras conectar. `true`: no había ninguna viva y se están reabriendo las guardadas.
       * `enUso`: la ventana ya tenía terminales. El usuario puede estar tecleando, y su siguiente Enter
       * ejecutaría la línea que apareciera debajo: no se escribe ninguna, salvo que lo haya cerrado fi con su diálogo.
       */
      alConectar: (lista: readonly SessionInfo[], enUso: boolean): boolean => {
        alDia.current = true
        // Una reapertura a medias era con el daemon anterior.
        clearTimeout(reapertura.current?.plazo)
        reapertura.current = null
        const vivas = new Set(lista.filter(({ alive }) => alive).map(({ id }) => id))
        const siguen = new Map([...leerReabiertas()].filter(([id]) => vivas.has(id)))
        // Antes de darlas por conocidas: cada anotación avisa, y a las demás les parecería que ya se envió algo.
        for (const [id, { fase }] of siguen) if (fase !== 'enviada') anotarIntacta(id)
        cambiarReabiertas(siguen)
        if (vivas.size > 0) return false
        const sinEscribir = enUso && !congelado.current
        renovar()
        const plan = planDeRestauracion(leerEspacio(), Date.now())
        if (plan === null) return false
        void reabrir(plan, sinEscribir)
        return true
      },
      /** `true`: es una de las que se están reabriendo. */
      alLlegar: ({ id, cwd, command }: SessionInfo): boolean => {
        const enCurso = reapertura.current
        // La que no llegó a abrirse no puede prestarle su línea a otra.
        pedidas.current = pedidas.current.filter(({ hasta }) => Date.now() < hasta)
        const pedida = pedidas.current.find((una) => command === null && una.cwd === cwd)
        if (enCurso === null && pedida !== undefined) {
          pedidas.current = pedidas.current.filter((una) => una !== pedida)
          cambiarReabiertas(new Map(reabiertasRef.current).set(id, pedida.reabierta))
          return false
        }
        const terminal = enCurso?.colas.get(cwd)?.shift()
        if (enCurso === null || terminal === undefined) return false
        enCurso.mapa.set(terminal.id, id)
        enCurso.carpetas.set(id, cwd)
        const { prefill, reanuda, agente, origen } = terminal
        if (prefill !== null || origen !== null) {
          const fase = prefill !== null && enCurso.escritas ? 'escrita' : 'limpia'
          const nueva: Reabierta = { prefill, reanuda, agente, origen, fase, tocada: false }
          cambiarReabiertas(new Map(reabiertasRef.current).set(id, nueva))
        }
        if (enCurso.mapa.size === enCurso.plan.terminales.length) terminar()
        return true
      },
      /** Cuántas volverían, y cuántas de ellas con su línea escrita. */
      vuelta: (): Vuelta => {
        const vuelven = loQueHay().slice(0, MAX_TERMINALES_GUARDADAS)
        return { terminales: vuelven.length, conLinea: vuelven.filter(({ prefill }) => prefill !== null).length }
      },
      reabriendo: () => reapertura.current !== null,
      /** La próxima terminal nueva en esa carpeta trae escrita la línea que reanuda un agente. */
      dejarEscrita: (cwd: string, { prefill, agente }: Pick<Reabierta, 'prefill' | 'agente'>): void => {
        const reabierta: Reabierta = { prefill, agente, reanuda: true, origen: null, fase: 'escrita', tocada: false }
        pedidas.current.push({ cwd, reabierta, hasta: Date.now() + ESPERA_REAPERTURA_MS })
      },
      esperaSuLinea,
      /** fi va a escribir en ella algo que no pasa por el teclado. */
      tocar,
      /** El usuario abre otra terminal; si es a mitad de una reapertura, puede confundirse con las suyas. */
      alCrear: (cwd: string) => void reapertura.current?.dudosas.add(cwd),
      /** El usuario la cerró: no vuelve al reabrir. */
      alCerrar: (id: string) => guardado.current.cerrar(id),
      /** Vuelve a escribir, sin Enter, lo que se guardó de esa terminal. `null` si no hay nada. */
      reanudacion: (id: string): (() => void) | null => {
        const reabierta = reabiertasRef.current.get(id)
        if (!reabierta || reabierta.prefill === null) return null
        return () => {
          // Ctrl+U primero: si seguía escrito, quedaría dos veces.
          window.estacion.input(id, `\x15${reabierta.prefill}`)
          if (reabierta.fase === 'limpia') anotarReabierta(id, { fase: 'escrita', tocada: false })
        }
      },
      /** Las que están en el prompt y pueden reanudar su agente (`esReanudable`). */
      reanudables,
      /** Envía el Enter de esas terminales; la que ya no cumpla se queda como está. */
      reanudar: (ids: readonly string[]) => {
        for (const { id } of reanudables()) {
          if (!ids.includes(id)) continue
          if (actual.current.montadas.includes(id)) enviar(id)
          else {
            // El daemon solo admite teclas de quien está enganchado.
            porEnviar.current.add(id)
            window.estacion.attach(id, 80, 24)
          }
        }
      },
    }
  }, [anotarReabierta, cambiarReabiertas, enviar, esperaSuLinea, loQueHay, reabrir, renovar, terminar, tocar])
  return { espacio, reabiertas }
}
