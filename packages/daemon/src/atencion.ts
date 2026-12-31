import type { EventoSenal, SessionAttention } from '@estacion/protocol'
import type { EstadoPrograma, ResumenPrograma } from './estado-programa.js'

/** Un comando más corto no deja `terminó`: `ls` no merece un aviso. */
export const MINIMO_PARA_TERMINO_MS = 10_000

/** Lo que dice el PTY. Indicio: también puede escribirlo el `cat` de un archivo. */
export type SenalPty =
  | { tipo: 'marca'; marca: 'A' | 'C' }
  | { tipo: 'marca'; marca: 'D'; exit: number | null }
  | { tipo: 'aviso' }
  | { tipo: 'campana' }
  | { tipo: 'progreso'; valor: number }
  /** OSC 7501: lo que el programa dice de sí mismo; `null` = lo retiró. */
  | { tipo: 'programa'; resumen: ResumenPrograma | null }

/** Qué pudo significar lo tecleado para un agente que espera o trabaja. */
export type ClaseDeEntrada = 'corte' | 'respuesta' | 'otra'

/**
 * `corte`: Esc o ⌃C, que en Claude interrumpen el turno o rechazan un permiso.
 * `respuesta`: lo que elige en un diálogo de permiso (Enter, el número de una
 * opción, y o n) o un texto ya enviado. ⇧↵ (`ESC CR`) solo baja de línea.
 */
export function claseDeEntrada(datos: string | Uint8Array): ClaseDeEntrada {
  const texto = typeof datos === 'string' ? datos : Buffer.from(datos).toString('latin1')
  if (texto === '\x1b' || texto === '\x03') return 'corte'
  return /^[1-9yn]$/i.test(texto) || (texto.endsWith('\r') && texto !== '\x1b\r') ? 'respuesta' : 'otra'
}

export type Senal =
  | SenalPty
  /** Llegó por el socket de señales con el token de la sesión. `agente` acompaña a `inicio` y a `salida`. */
  | { tipo: 'evento'; evento: EventoSenal; agente: SessionAttention['agentSession'] }
  /** Un menú de los que Codex abre sin decirlo: está en la pantalla, o ya no. */
  | { tipo: 'menu'; visible: boolean }
  | { tipo: 'entrada'; clase: ClaseDeEntrada }
  | { tipo: 'muerte'; exit: number }
  | { tipo: 'visto'; seq: number }

export interface EstadoAtencion extends SessionAttention {
  /** Hay un Claude con los hooks de fi: las secuencias del PTY dejan de contar. */
  conHooks: boolean
  /** Cuándo empezó el comando abierto (OSC 133 C sin su D). */
  comandoDesde: number | null
  /**
   * Lo último que declaró por OSC 7501 el programa en primer plano. Mientras lo
   * haya, BEL, OSC 9 y OSC 9;4 no cuentan.
   */
  programa: ResumenPrograma | null
  /** Te necesita por un menú que se ve en la pantalla: solo deja de hacerlo cuando desaparece. */
  menu: boolean
}

export function atencionInicial(id: string, ahora: number): EstadoAtencion {
  return {
    id,
    state: 'unknown',
    source: 'none',
    reason: null,
    exitCode: null,
    since: ahora,
    seq: 0,
    seen: false,
    agentSession: null,
    conHooks: false,
    comandoDesde: null,
    programa: null,
    menu: false,
  }
}

export function atencionPublica(estado: EstadoAtencion): SessionAttention {
  const { conHooks: _conHooks, comandoDesde: _comandoDesde, programa: _programa, menu: _menu, ...publica } = estado
  return publica
}

type Transicion = Pick<EstadoAtencion, 'state' | 'source'> &
  Partial<
    Pick<EstadoAtencion, 'reason' | 'exitCode' | 'agentSession' | 'conHooks' | 'comandoDesde' | 'programa' | 'menu'>
  >

const LIMPIO = { conHooks: false, agentSession: null, comandoDesde: null, programa: null, menu: false } as const

/**
 * Repetir lo que ya se sabe no es una transición: devuelve el mismo objeto, y
 * así una ráfaga de pitidos no genera ni avisos ni tráfico.
 */
function pasar(estado: EstadoAtencion, ahora: number, cambio: Transicion): EstadoAtencion {
  // Cuando habla un hook, lo que el programa dijera por el PTY deja de contar.
  const programa = cambio.source === 'hook' ? null : estado.programa
  const nuevo = { ...estado, reason: null, exitCode: null, programa, menu: false, ...cambio }
  const claves = [
    'state',
    'source',
    'reason',
    'exitCode',
    'agentSession',
    'conHooks',
    'comandoDesde',
    'programa',
    'menu',
  ] as const
  // Un segundo permiso después de haber visto el primero sí es noticia.
  const yaVisto = estado.seen && nuevo.state === 'needs-you'
  if (!yaVisto && claves.every((clave) => nuevo[clave] === estado[clave])) return estado
  return { ...nuevo, since: ahora, seq: estado.seq + 1, seen: false }
}

/** Sin hooks que lo digan: hay un comando corriendo o no se sabe nada. */
function segunComando(estado: EstadoAtencion): Transicion {
  return estado.comandoDesde === null ? { state: 'unknown', source: 'none' } : { state: 'busy', source: 'mark' }
}

function terminarComando(
  estado: EstadoAtencion,
  ahora: number,
  desde: number | null,
  exit: number | null,
): EstadoAtencion {
  // El bucle ya dijo cómo acabó; el fin de su proceso no es otra noticia.
  if (estado.reason === 'loop-ok' || estado.reason === 'loop-failed') return { ...estado, ...LIMPIO }
  // El programa dijo cómo acabó justo antes de salir: tampoco. La fuente pasa a ser la marca, que prueba que ya no corre.
  const yaLoDijo = estado.programa !== null && estado.state === 'done'
  if (yaLoDijo) return { ...estado, ...LIMPIO, source: 'mark' }
  const avisa = estado.conHooks || (desde !== null && ahora - desde >= MINIMO_PARA_TERMINO_MS)
  return pasar(estado, ahora, {
    ...LIMPIO,
    source: 'mark',
    ...(avisa ? { state: 'done', reason: 'command', exitCode: exit } : { state: 'idle' }),
  })
}

function aplicarMarca(
  estado: EstadoAtencion,
  senal: Extract<SenalPty, { tipo: 'marca' }>,
  ahora: number,
): EstadoAtencion {
  const abierto = estado.comandoDesde !== null || estado.conHooks
  if (senal.marca === 'C') {
    // Un shell que ya emita OSC 133 repite la marca del shim: cuenta la primera.
    // Con un programa que ya hablaba, es una orden nueva dentro de `ssh`.
    if (estado.comandoDesde !== null && estado.programa === null) return estado
    return pasar(estado, ahora, {
      state: 'busy',
      source: 'mark',
      comandoDesde: estado.comandoDesde ?? ahora,
      programa: null,
    })
  }
  if (abierto) return terminarComando(estado, ahora, estado.comandoDesde, senal.marca === 'D' ? senal.exit : null)
  // Hay prompt y ningún comando: si algo figuraba trabajando, o un programa esperando, ya no.
  const enMarcha =
    estado.state === 'busy' || ((estado.programa !== null || estado.menu) && estado.state === 'needs-you')
  if (senal.marca === 'A' && (estado.state === 'unknown' || enMarcha)) {
    return pasar(estado, ahora, { state: 'idle', source: 'mark', programa: null })
  }
  return estado
}

function aplicarEvento(
  estado: EstadoAtencion,
  { evento, agente }: Extract<Senal, { tipo: 'evento' }>,
  ahora: number,
): EstadoAtencion {
  switch (evento) {
    case 'inicio': {
      // Compactar la conversación repite `SessionStart` a mitad de turno.
      const sigueIgual = estado.conHooks && agente !== null && agente.ref === estado.agentSession?.ref
      if (sigueIgual && estado.state === 'busy') return estado
      return pasar(estado, ahora, { state: 'idle', source: 'hook', conHooks: true, agentSession: agente })
    }
    case 'prompt':
    case 'bucle-vuelta':
      return pasar(estado, ahora, { state: 'busy', source: 'hook' })
    case 'permiso':
      return pasar(estado, ahora, { state: 'needs-you', source: 'hook', reason: 'permission' })
    case 'pregunta':
      return pasar(estado, ahora, { state: 'needs-you', source: 'hook', reason: 'question' })
    case 'inactivo':
      if (estado.state !== 'busy' || estado.source !== 'hook') return estado
      return pasar(estado, ahora, { state: 'needs-you', source: 'hook', reason: 'waiting' })
    case 'fin':
      return pasar(estado, ahora, { state: 'done', source: 'hook', reason: 'turn' })
    case 'fallo':
      return pasar(estado, ahora, { state: 'done', source: 'hook', reason: 'error' })
    case 'bucle-ok':
      return pasar(estado, ahora, { state: 'done', source: 'hook', reason: 'loop-ok' })
    case 'bucle-fallo':
      return pasar(estado, ahora, { state: 'done', source: 'hook', reason: 'loop-failed' })
    case 'salida':
      if (!estado.conHooks) return estado
      // Con `/clear` o `/resume`, la despedida de la conversación vieja puede llegar tras el `inicio` de la nueva.
      if (agente !== null && estado.agentSession !== null && agente.ref !== estado.agentSession.ref) return estado
      return pasar(estado, ahora, { ...segunComando(estado), conHooks: false, agentSession: null, programa: null })
  }
}

const SEGUN_PROGRAMA: Record<EstadoPrograma, Pick<Transicion, 'state' | 'reason'>> = {
  idle: { state: 'idle' },
  working: { state: 'busy' },
  done: { state: 'done', reason: 'turn' },
  error: { state: 'done', reason: 'error' },
  blocked: { state: 'needs-you' },
}

/**
 * Un hook sabe más y no se puede falsificar desde el PTY: mientras lo último lo
 * dijera él, manda. OSC 7501 rellena lo que calla: lo de antes de `inicio`
 * (confiar en la carpeta) y qué pasa tras una interrupción.
 */
function aplicarPrograma(estado: EstadoAtencion, resumen: ResumenPrograma | null, ahora: number): EstadoAtencion {
  const enMarcha = estado.conHooks || estado.state === 'busy' || estado.state === 'needs-you'
  if (estado.source === 'hook' && enMarcha) return estado
  const { programa } = estado
  if (resumen === null) {
    if (programa === null) return estado
    return pasar(estado, ahora, { ...segunComando(estado), programa: null })
  }
  // Los programas repiten su estado al cambiar el mensaje o el progreso.
  if (programa?.estado === resumen.estado && programa.motivo === resumen.motivo) return estado
  return pasar(estado, ahora, {
    ...(resumen.estado === 'blocked' && { reason: resumen.motivo ?? 'waiting' }),
    ...SEGUN_PROGRAMA[resumen.estado],
    source: 'sequence',
    programa: resumen,
  })
}

/** Devuelve el MISMO objeto si la señal no cambia nada. */
export function aplicarSenal(estado: EstadoAtencion, senal: Senal, ahora: number): EstadoAtencion {
  // El trabajo que afirma un hook (también el del bucle) manda sobre lo que diga el PTY.
  // Y lo que el programa declara de sí mismo, sobre un pitido suyo.
  const loDijoOtro =
    estado.conHooks || (estado.state === 'busy' && estado.source === 'hook') || estado.programa !== null
  const mandaOtro = loDijoOtro || estado.menu
  switch (senal.tipo) {
    case 'marca':
      return aplicarMarca(estado, senal, ahora)
    case 'evento':
      return aplicarEvento(estado, senal, ahora)
    case 'muerte': {
      if (estado.comandoDesde !== null || estado.conHooks) {
        return terminarComando(estado, ahora, estado.comandoDesde, senal.exit)
      }
      // En el prompt no había nada que terminar. Sin marcas, la sesión entera era el comando.
      if (estado.state === 'idle' || estado.state === 'done') return estado
      return terminarComando(estado, ahora, estado.since, senal.exit)
    }
    case 'programa':
      return aplicarPrograma(estado, senal.resumen, ahora)
    case 'aviso':
      if (mandaOtro) return estado
      return pasar(estado, ahora, { state: 'needs-you', source: 'sequence', reason: 'bell' })
    case 'campana':
      if (mandaOtro || estado.state !== 'busy') return estado
      return pasar(estado, ahora, { state: 'needs-you', source: 'sequence', reason: 'bell' })
    case 'progreso':
      if (mandaOtro) return estado
      switch (senal.valor) {
        case 0:
          if (estado.state !== 'busy' || estado.source !== 'sequence') return estado
          // Con un comando abierto es una fase de su barra de progreso: lo que termina es el comando.
          if (estado.comandoDesde !== null) return pasar(estado, ahora, segunComando(estado))
          return pasar(estado, ahora, { state: 'done', source: 'sequence', reason: 'turn' })
        case 2:
          return pasar(estado, ahora, { state: 'done', source: 'sequence', reason: 'error' })
        case 4:
          return pasar(estado, ahora, { state: 'needs-you', source: 'sequence', reason: 'waiting' })
        default: {
          // Tras un turno terminado por progreso, el siguiente también cuenta.
          const otroTurno = estado.source === 'sequence' && (estado.state === 'done' || estado.state === 'idle')
          if (estado.state !== 'busy' && estado.state !== 'unknown' && !otroTurno) return estado
          return pasar(estado, ahora, { state: 'busy', source: 'sequence' })
        }
      }
    case 'menu':
      if (!senal.visible) return estado.menu ? pasar(estado, ahora, segunComando(estado)) : estado
      if (loDijoOtro) return estado
      return pasar(estado, ahora, { state: 'needs-you', source: 'sequence', reason: 'waiting', menu: true })
    case 'entrada':
      // Moverse por él no es contestarlo.
      if (estado.menu) return estado
      // Claude no avisa cuando lo interrumpen: no se sabe qué hace hasta que vuelva a decir algo.
      if (senal.clase === 'corte' && estado.conHooks && (estado.state === 'busy' || estado.state === 'needs-you')) {
        return pasar(estado, ahora, { state: 'unknown', source: 'none', programa: null })
      }
      if (estado.state !== 'needs-you') return estado
      if (estado.programa !== null) {
        // El programa dirá qué hace ahora. Se olvida lo que dijo para que un segundo bloqueo igual sea noticia.
        return senal.clase === 'otra' ? estado : pasar(estado, ahora, { ...segunComando(estado), programa: null })
      }
      if (estado.reason === 'permission' && senal.clase !== 'respuesta') return estado
      return pasar(estado, ahora, estado.source === 'hook' ? { state: 'busy', source: 'hook' } : segunComando(estado))
    case 'visto': {
      if (senal.seq !== estado.seq || estado.seen) return estado
      if (estado.state === 'done') {
        return { ...estado, state: 'idle', reason: null, exitCode: null, since: ahora, seen: true }
      }
      // Lo que pide un BEL se atiende mirando; un bloqueo declarado sigue hasta responderlo.
      if (estado.state === 'needs-you' && estado.source === 'sequence' && estado.programa === null && !estado.menu) {
        return { ...estado, ...segunComando(estado), reason: null, since: ahora, seen: true }
      }
      return { ...estado, seen: true }
    }
  }
}
