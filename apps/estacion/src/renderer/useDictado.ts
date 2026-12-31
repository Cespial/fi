import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { MotivoDictado } from '../shared/dictado.js'
import { escribirDictado, retenerEntrada, soltarEntrada } from './insertar-dictado.js'
import { escucharTeclaDictado, type ControlDictado } from './tecla-dictado.js'
import { enfocarTerminal, tecladoEnTerminal } from './teclado-terminal.js'

/** Delante del id de una fila de la mesa, o del encargo que se escribe en ⌘P: lo dictado va a su campo, no a una terminal. */
export const DE_LA_MESA = 'mesa:'
/** El campo con el teclado que admite dictado, si lo hay. */
const campoDictable = () => document.activeElement?.getAttribute('data-dictado') ?? null

interface Contexto {
  /** La terminal del panel con foco; `null` si no hay o sin conexión. */
  terminal: string | null
  rama: string | null
  /** Sigue abierta y admite lo que se le escriba. */
  admite: (sesion: string) => boolean
  /** Si era para otro agente, lo lleva a la mesa y no se escribe ahí. */
  dirigir: (texto: string, sesion: string) => boolean
  /** Se va a escribir en ella. */
  alEscribir: (sesion: string) => void
  avisarEnBarra: (texto: string) => void
  fallar: (contexto: string, error: unknown) => void
}

export interface Dictando {
  id: number
  /** Donde empezó, una terminal o una fila de la mesa: ahí se escribe, esté el foco donde esté. */
  sesion: string
  modo: 'mantenido' | 'libre' | 'terminando'
  desde: number
  /** Al acabar no se escribe: se ofrece copiarlo. */
  soloConservar: boolean
  /** Hasta que el micrófono no está abierto no se enseña nada. */
  escuchando: boolean
  firme: string
  provisional: string
}

/** Lo escrito en un campo y, detrás, lo que se va entendiendo. */
export const conParcial = (texto: string, { firme, provisional }: Dictando): string =>
  [texto.trimEnd(), firme, provisional].filter(Boolean).join(' ')

/** Un dictado que no tenía dónde escribirse. */
export interface DictadoConservado {
  texto: string
  porque: string
}

/** Mantener ⌘ menos que esto antes de irse a otra app era un atajo, no un dictado. */
const MINIMO_AL_SALIR_MS = 1_000

const AJUSTES = 'Ajustes del Sistema ›'
const MENSAJES: Record<Exclude<MotivoDictado, 'permiso-dado'>, string> = {
  'sin-permiso': `fi no puede usar el micrófono; actívalo en ${AJUSTES} Privacidad y seguridad › Micrófono`,
  'sin-soporte': 'hace falta macOS 26',
  'sin-idioma': 'macOS no dicta en ese idioma; cambia «dictado» en config.json',
  'sin-modelo': `falta el modelo de voz; activa el dictado en ese idioma en ${AJUSTES} Teclado › Dictado`,
  'sin-microfono': 'no hay ningún micrófono',
  fallo: 'se interrumpió',
}

export function useDictado(contexto: Contexto) {
  const actual = useRef(contexto)
  useLayoutEffect(() => {
    actual.current = contexto
  })
  const [disponible, setDisponible] = useState(false)
  // El gesto lo lee al pulsar, sin esperar a que React pinte.
  const enCurso = useRef<Dictando | null>(null)
  const [dictando, setDictando] = useState<Dictando | null>(null)
  const [conservado, setConservado] = useState<DictadoConservado | null>(null)
  const ultimoId = useRef(0)

  const cambiar = useCallback((siguiente: Dictando | null) => {
    enCurso.current = siguiente
    setDictando(siguiente)
  }, [])

  const control = useMemo<ControlDictado>(
    () => ({
      modo: () => enCurso.current?.modo ?? null,
      // Ni con otra franja o un diálogo abiertos, ni escribiendo en otro campo de fi.
      puede: () =>
        campoDictable() !== null ||
        (document.querySelector('dialog[open]') === null &&
          (tecladoEnTerminal() || document.activeElement === document.body)),
      empezar: (manosLibres) => {
        const { terminal, rama } = actual.current
        const sesion = campoDictable() ?? terminal
        if (sesion === null || enCurso.current !== null) return
        const id = ++ultimoId.current
        const modo = manosLibres ? 'libre' : 'mantenido'
        cambiar({
          id,
          sesion,
          modo,
          desde: performance.now(),
          soloConservar: false,
          escuchando: false,
          firme: '',
          provisional: '',
        })
        window.estacion.dictadoEmpezar(id, manosLibres, rama)
      },
      terminar: () => {
        const este = enCurso.current
        if (este === null) return
        cambiar({ ...este, modo: 'terminando' })
        retenerEntrada(este.sesion)
        window.estacion.dictadoTerminar(este.id)
      },
      dejar: () => {
        const este = enCurso.current
        if (este === null) return
        const breve = performance.now() - este.desde < MINIMO_AL_SALIR_MS
        cambiar(breve ? null : { ...este, modo: 'terminando', soloConservar: true })
        if (breve) window.estacion.dictadoCancelar(este.id)
        else window.estacion.dictadoTerminar(este.id)
      },
      cancelar: () => {
        const este = enCurso.current
        if (este === null) return
        cambiar(null)
        window.estacion.dictadoCancelar(este.id)
        soltarEntrada(este.sesion)
      },
    }),
    [cambiar],
  )

  useEffect(() => {
    let vigente = true
    void window.estacion
      .dictadoDisponible()
      .catch(() => false)
      .then((hay) => {
        if (vigente) setDisponible(hay)
      })
    return () => {
      vigente = false
    }
  }, [])

  /** Lo deja escrito en esa terminal o campo y, si ya no se puede, ofrece copiarlo. */
  const escribir = useCallback((texto: string, sesion: string) => {
    const { admite, alEscribir } = actual.current
    const enCampo = sesion.startsWith(DE_LA_MESA)
    if (enCampo || admite(sesion)) {
      if (!enCampo) alEscribir(sesion)
      // El espacio separa este dictado del siguiente.
      if (escribirDictado(sesion, `${texto} `)) return
    }
    const porque = enCampo ? 'El campo donde dictabas se cerró' : 'La terminal donde dictabas ya no admite texto'
    setConservado({ texto, porque })
  }, [])

  useEffect(() => (disponible ? escucharTeclaDictado(control) : undefined), [control, disponible])

  useEffect(
    () =>
      window.estacion.onDictado((evento) => {
        const este = enCurso.current
        if (este === null || este.id !== evento.id) return
        const { avisarEnBarra, dirigir, fallar } = actual.current
        if (evento.t === 'escuchando') return cambiar({ ...este, escuchando: true })
        if (evento.t === 'parcial') {
          return cambiar({ ...este, firme: evento.firme, provisional: evento.provisional })
        }
        cambiar(null)
        if (evento.t === 'final') {
          if (evento.texto === '') return soltarEntrada(este.sesion)
          if (este.soloConservar) {
            return setConservado({ texto: evento.texto, porque: 'Saliste de fi mientras dictabas' })
          }
          const enCampo = este.sesion.startsWith(DE_LA_MESA)
          const dirigido = !enCampo && dirigir(evento.texto, este.sesion)
          if (!dirigido) escribir(evento.texto, este.sesion)
          return soltarEntrada(este.sesion, dirigido)
        }
        soltarEntrada(este.sesion)
        if (evento.motivo === 'permiso-dado') return avisarEnBarra('micrófono permitido · mantén ⌘ derecha y habla')
        if (evento.texto !== '') setConservado({ texto: evento.texto, porque: 'El dictado se interrumpió' })
        else fallar('Dictado', MENSAJES[evento.motivo])
      }),
    [cambiar, escribir],
  )

  // Al quitarse la franja el foco se queda en ninguna parte.
  useEffect(() => (conservado === null ? undefined : enfocarTerminal), [conservado])

  return {
    dictando,
    conservado,
    conservar: setConservado,
    escribir,
    olvidarConservado: useCallback(() => setConservado(null), []),
    /** Manos libres, desde ⌘K; `null` = no se puede. */
    dictar: disponible && dictando === null && contexto.terminal !== null ? () => control.empezar(true) : null,
  }
}
