import { describe, expect, test } from 'vitest'
import { sessionAttentionSchema, type EventoSenal } from '@estacion/protocol'
import {
  aplicarSenal,
  atencionInicial,
  atencionPublica,
  claseDeEntrada,
  MINIMO_PARA_TERMINO_MS,
  type EstadoAtencion,
  type Senal,
} from '../src/atencion.js'
import type { EstadoPrograma, ResumenPrograma } from '../src/estado-programa.js'

const T0 = 1_000_000
const LARGO = MINIMO_PARA_TERMINO_MS
const REF = '4f5a1f0e-3c5e-4a0b-9d0f-0123456789ab'
const AGENTE = { ref: REF, configDir: '/cuentas/dos' }

const C: Senal = { tipo: 'marca', marca: 'C' }
const A: Senal = { tipo: 'marca', marca: 'A' }
const D = (exit: number | null): Senal => ({ tipo: 'marca', marca: 'D', exit })
const muerte = (exit: number): Senal => ({ tipo: 'muerte', exit })
const progreso = (valor: number): Senal => ({ tipo: 'progreso', valor })
const evento = (nombre: EventoSenal): Senal => ({
  tipo: 'evento',
  evento: nombre,
  agente: nombre === 'inicio' ? AGENTE : null,
})
const programa = (estado: EstadoPrograma | null, motivo: ResumenPrograma['motivo'] = null): Senal => ({
  tipo: 'programa',
  resumen: estado === null ? null : { estado, motivo },
})
const AVISO: Senal = { tipo: 'aviso' }
const CAMPANA: Senal = { tipo: 'campana' }
const teclea = (datos: string): Senal => ({ tipo: 'entrada', clase: claseDeEntrada(datos) })
const ENTRADA = teclea('\r')

/** Aplica señales en T0; un número adelanta el reloj esos ms. */
function tras(...pasos: Array<Senal | number>): EstadoAtencion {
  let ahora = T0
  let estado = atencionInicial('0123456789abcdef', T0)
  for (const paso of pasos) {
    if (typeof paso === 'number') ahora += paso
    else estado = aplicarSenal(estado, paso, ahora)
  }
  return estado
}

const visto = (estado: EstadoAtencion, ahora = T0): EstadoAtencion =>
  aplicarSenal(estado, { tipo: 'visto', seq: estado.seq }, ahora)

describe('comandos del shell', () => {
  test.each<[string, Array<Senal | number>, Partial<EstadoAtencion>]>([
    ['prompt', [A], { state: 'idle', source: 'mark' }],
    ['comando en curso', [A, C], { state: 'busy', source: 'mark', comandoDesde: T0 }],
    ['corto', [C, LARGO - 1, D(0)], { state: 'idle', source: 'mark', comandoDesde: null }],
    ['largo', [C, LARGO, D(3)], { state: 'done', source: 'mark', reason: 'command', exitCode: 3 }],
    ['largo sin código', [C, LARGO, D(null)], { state: 'done', reason: 'command', exitCode: null }],
    ['prompt sin D', [C, LARGO, A], { state: 'done', reason: 'command', exitCode: null }],
    ['muerte larga', [C, LARGO, muerte(255)], { state: 'done', reason: 'command', exitCode: 255 }],
    ['muerte corta', [C, 5, muerte(0)], { state: 'idle', source: 'mark' }],
    ['muerte en el prompt', [A, LARGO, muerte(0)], { state: 'idle', source: 'mark' }],
    ['sin marcas, muere tarde', [LARGO, muerte(1)], { state: 'done', reason: 'command', exitCode: 1 }],
    ['sin marcas, muere pronto', [5, muerte(1)], { state: 'idle', source: 'mark', exitCode: null }],
    ['D sin comando abierto', [D(0)], { state: 'unknown', seq: 0 }],
  ])('%s', (_nombre, pasos, esperado) => {
    expect(tras(...pasos)).toMatchObject(esperado)
  })

  test('la marca C repetida por otro shim no reinicia el cronómetro', () => {
    expect(tras(C, LARGO, C, D(0))).toMatchObject({ state: 'done' })
  })

  test('el A que sigue a un D no toca lo terminado', () => {
    const terminado = tras(C, LARGO, D(0))
    expect(aplicarSenal(terminado, A, T0 + LARGO)).toBe(terminado)
  })
})

describe('hooks', () => {
  test('inicio guarda la sesión del agente', () => {
    expect(tras(C, evento('inicio'))).toMatchObject({
      state: 'idle',
      source: 'hook',
      conHooks: true,
      agentSession: AGENTE,
    })
  })

  test.each<[EventoSenal, Partial<EstadoAtencion>]>([
    ['prompt', { state: 'busy', reason: null }],
    ['bucle-vuelta', { state: 'busy', reason: null }],
    ['permiso', { state: 'needs-you', reason: 'permission' }],
    ['pregunta', { state: 'needs-you', reason: 'question' }],
    ['fin', { state: 'done', reason: 'turn' }],
    ['fallo', { state: 'done', reason: 'error' }],
    ['bucle-ok', { state: 'done', reason: 'loop-ok' }],
    ['bucle-fallo', { state: 'done', reason: 'loop-failed' }],
  ])('%s', (nombre, esperado) => {
    expect(tras(C, evento(nombre))).toMatchObject({ ...esperado, source: 'hook', seen: false })
  })

  test('inactivo solo cuenta si estaba trabajando según un hook', () => {
    expect(tras(evento('prompt'), evento('inactivo'))).toMatchObject({ state: 'needs-you', reason: 'waiting' })
    expect(tras(evento('fin'), evento('inactivo'))).toMatchObject({ state: 'done', reason: 'turn' })
    expect(tras(C, evento('inactivo'))).toMatchObject({ state: 'busy', source: 'mark' })
  })

  test('salida suelta al agente y el comando sigue hasta su D', () => {
    const fuera = tras(C, evento('inicio'), evento('salida'))
    expect(fuera).toMatchObject({ state: 'busy', source: 'mark', conHooks: false, agentSession: null })
    expect(aplicarSenal(fuera, D(0), T0 + 5)).toMatchObject({ state: 'idle' })
    // En un shell sin marcas no hay comando que afirmar.
    expect(tras(evento('inicio'), evento('salida'))).toMatchObject({ state: 'unknown', source: 'none' })
    // Una salida que llega cuando ya no hay agente no inventa trabajo.
    expect(tras(C, D(0), evento('salida'))).toMatchObject({ state: 'idle', source: 'mark' })
  })

  test('la salida de la conversación anterior no borra la nueva', () => {
    const salida = (ref: string): Senal => ({ tipo: 'evento', evento: 'salida', agente: { ref, configDir: null } })
    const nueva = tras(C, evento('inicio'))
    expect(aplicarSenal(nueva, salida('11111111-3c1f-4b7e-9d55-1a2b3c4d5e6f'), T0)).toBe(nueva)
    expect(aplicarSenal(nueva, salida(AGENTE.ref), T0)).toMatchObject({ conHooks: false, agentSession: null })
  })

  test('un agente que muere sin despedirse avisa aunque durara poco', () => {
    expect(tras(C, evento('inicio'), 5, D(137))).toMatchObject({
      state: 'done',
      reason: 'command',
      exitCode: 137,
      conHooks: false,
      agentSession: null,
    })
  })

  test('compactar a mitad de turno no lo da por ocioso; otra conversación sí', () => {
    const trabajando = tras(evento('inicio'), evento('prompt'))
    expect(aplicarSenal(trabajando, evento('inicio'), T0)).toBe(trabajando)
    const otra: Senal = { tipo: 'evento', evento: 'inicio', agente: { ...AGENTE, ref: REF.replace('4', '5') } }
    expect(aplicarSenal(trabajando, otra, T0)).toMatchObject({ state: 'idle' })
  })

  test('el fin del proceso del bucle no pisa su resultado', () => {
    const verde = tras(C, evento('bucle-vuelta'), LARGO, evento('bucle-ok'))
    expect(aplicarSenal(verde, D(0), T0 + LARGO)).toMatchObject({
      reason: 'loop-ok',
      seq: verde.seq,
      comandoDesde: null,
    })
  })
})

describe('secuencias del PTY', () => {
  test.each<[string, Array<Senal | number>, Partial<EstadoAtencion>]>([
    ['aviso', [AVISO], { state: 'needs-you', source: 'sequence', reason: 'bell' }],
    ['campana con comando', [C, CAMPANA], { state: 'needs-you', source: 'sequence', reason: 'bell' }],
    ['campana en el prompt (autocompletar)', [A, CAMPANA], { state: 'idle', source: 'mark' }],
    ['campana sin marcas (ssh, bash)', [CAMPANA], { state: 'unknown' }],
    ['progreso 1', [progreso(1)], { state: 'busy', source: 'sequence' }],
    ['progreso 3', [C, progreso(3)], { state: 'busy', source: 'sequence' }],
    ['progreso en el prompt', [A, progreso(1)], { state: 'idle', source: 'mark' }],
    ['progreso 0', [progreso(1), progreso(0)], { state: 'done', source: 'sequence', reason: 'turn' }],
    ['progreso 0 con un comando abierto', [C, progreso(1), progreso(0)], { state: 'busy', source: 'mark' }],
    ['progreso 0 suelto', [C, progreso(0)], { state: 'busy', source: 'mark' }],
    ['progreso 2', [progreso(2)], { state: 'done', source: 'sequence', reason: 'error' }],
    ['progreso 4', [progreso(4)], { state: 'needs-you', source: 'sequence', reason: 'waiting' }],
    ['segundo turno', [progreso(1), progreso(0), progreso(1)], { state: 'busy', source: 'sequence' }],
    ['prompt tras un progreso abandonado', [progreso(1), A], { state: 'idle', source: 'mark' }],
  ])('%s', (_nombre, pasos, esperado) => {
    expect(tras(...pasos)).toMatchObject(esperado)
  })

  test.each([AVISO, CAMPANA, progreso(0), progreso(1), progreso(2), progreso(4)])(
    'con hooks, o en una vuelta del bucle, no cambia nada: %j',
    (senal) => {
      for (const estado of [tras(C, evento('inicio'), evento('prompt')), tras(C, evento('bucle-vuelta'))]) {
        expect(aplicarSenal(estado, senal, T0)).toBe(estado)
      }
    },
  )

  test('una ráfaga de avisos es una sola transición', () => {
    expect(tras(AVISO, AVISO, AVISO).seq).toBe(1)
  })
})

describe('respuesta y visto', () => {
  test('escribir responde a lo que pedía', () => {
    expect(tras(C, evento('permiso'), ENTRADA)).toMatchObject({ state: 'busy', source: 'hook' })
    expect(tras(C, AVISO, ENTRADA)).toMatchObject({ state: 'busy', source: 'mark' })
    expect(tras(AVISO, ENTRADA)).toMatchObject({ state: 'unknown', source: 'none' })
    const comando = tras(C)
    expect(aplicarSenal(comando, ENTRADA, T0)).toBe(comando)
  })

  test.each(['\x1b', '\x03'])(
    'interrumpir a Claude (%j) deja de afirmar que trabaja hasta la siguiente señal',
    (corte) => {
      const trabajando = [C, evento('inicio'), evento('prompt')]
      const cortado = tras(...trabajando, teclea(corte))
      expect(cortado).toMatchObject({ state: 'unknown', source: 'none', conHooks: true, agentSession: AGENTE })
      // El recordatorio de inactividad no pide nada: quien interrumpió está delante.
      expect(aplicarSenal(cortado, evento('inactivo'), T0)).toBe(cortado)
      expect(aplicarSenal(cortado, CAMPANA, T0)).toBe(cortado)
      // Si en realidad no se interrumpió, lo siguiente que diga el hook manda.
      expect(aplicarSenal(cortado, evento('fin'), T0)).toMatchObject({ state: 'done', reason: 'turn' })
      expect(aplicarSenal(cortado, evento('prompt'), T0)).toMatchObject({ state: 'busy', source: 'hook' })
      expect(aplicarSenal(cortado, D(0), T0)).toMatchObject({ state: 'done', reason: 'command' })
      // Rechazar un permiso también corta el turno.
      expect(tras(...trabajando, evento('permiso'), teclea(corte))).toMatchObject({ state: 'unknown', conHooks: true })
    },
  )

  test('Esc no dice nada de un bucle ni de un comando cualquiera', () => {
    for (const estado of [tras(C, evento('bucle-vuelta')), tras(C), tras(evento('inicio'))]) {
      expect(aplicarSenal(estado, teclea('\x1b'), T0)).toBe(estado)
    }
  })

  test.each(['hola', 'x', ' ', '\t', '\x7f', '\x1b\r', '\x1bb'])(
    'un permiso sigue pendiente si lo tecleado no puede responderlo: %j',
    (datos) => {
      const permiso = tras(evento('inicio'), evento('permiso'))
      expect(aplicarSenal(permiso, teclea(datos), T0)).toBe(permiso)
      // Una pregunta sí se contesta escribiendo.
      expect(tras(evento('inicio'), evento('pregunta'), teclea(datos))).toMatchObject({ state: 'busy' })
    },
  )

  test.each(['\r', '1', '3', 'y', 'N', 'no, usa pnpm\r'])('un permiso se da por respondido con %j', (datos) => {
    expect(tras(evento('inicio'), evento('permiso'), teclea(datos))).toMatchObject({ state: 'busy', source: 'hook' })
  })

  test('visto apaga lo terminado sin subir seq', () => {
    const terminado = tras(evento('fin'))
    expect(visto(terminado)).toMatchObject({
      state: 'idle',
      source: 'hook',
      reason: null,
      seq: terminado.seq,
      seen: true,
    })
  })

  test('visto cierra un indicio, pero un permiso sigue hasta que respondas', () => {
    expect(visto(tras(C, AVISO))).toMatchObject({ state: 'busy', source: 'mark', seen: true })
    const permiso = visto(tras(evento('permiso')))
    expect(permiso).toMatchObject({ state: 'needs-you', reason: 'permission', seen: true })
    // Un permiso nuevo tras haber visto el anterior vuelve a avisar.
    expect(aplicarSenal(permiso, evento('permiso'), T0)).toMatchObject({ seen: false, seq: permiso.seq + 1 })
  })

  test('visto de una transición anterior se ignora', () => {
    const estado = tras(evento('fin'))
    expect(aplicarSenal(estado, { tipo: 'visto', seq: estado.seq - 1 }, T0)).toBe(estado)
    const ya = visto(tras(evento('permiso')))
    expect(visto(ya)).toBe(ya)
  })
})

describe('estado declarado por el programa (OSC 7501)', () => {
  test.each<[EstadoPrograma, ResumenPrograma['motivo'], Partial<EstadoAtencion>]>([
    ['idle', null, { state: 'idle', reason: null }],
    ['working', null, { state: 'busy', reason: null }],
    ['done', null, { state: 'done', reason: 'turn' }],
    ['error', null, { state: 'done', reason: 'error' }],
    ['blocked', 'permission', { state: 'needs-you', reason: 'permission' }],
    ['blocked', 'question', { state: 'needs-you', reason: 'question' }],
    ['blocked', 'auth', { state: 'needs-you', reason: 'auth' }],
    ['blocked', null, { state: 'needs-you', reason: 'waiting' }],
  ])('%s %s', (estado, motivo, esperado) => {
    // Con las marcas de zsh y sin ellas (bash, dentro de ssh).
    for (const antes of [[C], []]) {
      expect(tras(...antes, programa(estado, motivo))).toMatchObject({ ...esperado, source: 'sequence', seen: false })
    }
  })

  test('gana a BEL, OSC 9 y OSC 9;4 mientras siga en primer plano', () => {
    for (const estado of [tras(C, programa('working')), visto(tras(C, programa('done'))), tras(C, programa('idle'))]) {
      for (const senal of [AVISO, CAMPANA, progreso(0), progreso(1), progreso(2), progreso(4)]) {
        expect(aplicarSenal(estado, senal, T0)).toBe(estado)
      }
    }
    // Lo que dijera antes un BEL se corrige.
    expect(tras(C, CAMPANA, programa('working'))).toMatchObject({ state: 'busy', source: 'sequence' })
    // Se retiró: vuelve a valer lo demás.
    expect(tras(C, programa('working'), programa(null))).toMatchObject({ state: 'busy', source: 'mark' })
    expect(tras(C, programa('working'), programa(null), AVISO)).toMatchObject({ reason: 'bell' })
    expect(tras(programa('working'), programa(null))).toMatchObject({ state: 'unknown', source: 'none' })
  })

  test('repetir el mismo estado no es noticia, ni siquiera ya visto', () => {
    const terminado = visto(tras(C, programa('done')))
    expect(terminado).toMatchObject({ state: 'idle', seen: true })
    expect(aplicarSenal(terminado, programa('done'), T0)).toBe(terminado)
    const permiso = visto(tras(C, programa('blocked', 'permission')))
    expect(aplicarSenal(permiso, programa('blocked', 'permission'), T0)).toBe(permiso)
    expect(tras(C, programa('done'), programa('working'), programa('done')).seq).toBe(4)
  })

  test('un bloqueo sigue tras verlo y tras teclear cualquier cosa; responder o cortar lo suelta', () => {
    const permiso = visto(tras(C, programa('blocked', 'permission')))
    expect(permiso).toMatchObject({ state: 'needs-you', seen: true })
    expect(aplicarSenal(permiso, teclea('x'), T0)).toBe(permiso)
    for (const datos of ['\r', '1', '\x1b', '\x03']) {
      const respondido = aplicarSenal(permiso, teclea(datos), T0)
      expect(respondido).toMatchObject({ state: 'busy', source: 'mark' })
      // El siguiente permiso avisa aunque no pasara por «trabaja».
      expect(aplicarSenal(respondido, programa('blocked', 'permission'), T0)).toMatchObject({ seen: false })
    }
  })

  test('se limpia al acabar el comando o la sesión', () => {
    for (const estado of ['idle', 'working', 'blocked'] as const) {
      for (const fin of [D(0), A, muerte(0)]) {
        const acabado = tras(C, programa(estado), fin)
        expect(acabado).toMatchObject({ state: 'idle', source: 'mark', programa: null })
        expect(aplicarSenal(acabado, C, T0)).toMatchObject({ state: 'busy', source: 'mark' })
      }
    }
    expect(tras(C, programa('blocked'), LARGO, D(1))).toMatchObject({ state: 'done', reason: 'command', exitCode: 1 })
    // Un shell que solo marca el prompt.
    expect(tras(programa('blocked'), A)).toMatchObject({ state: 'idle', source: 'mark', programa: null })
    // Una orden nueva dentro de ssh.
    expect(tras(C, programa('done'), C)).toMatchObject({ state: 'busy', source: 'mark', programa: null })
  })

  test('quien dijo cómo acabó no avisa otra vez al salir, y el comando consta como terminado', () => {
    for (const [estado, reason] of [
      ['done', 'turn'],
      ['error', 'error'],
    ] as const) {
      const dicho = tras(C, programa(estado))
      expect(aplicarSenal(dicho, D(3), T0 + LARGO)).toMatchObject({
        state: 'done',
        source: 'mark',
        reason,
        seq: dicho.seq,
        seen: false,
        comandoDesde: null,
        programa: null,
      })
    }
  })

  test('con un hook que habla, no cambia nada', () => {
    const estados = [
      tras(C, evento('inicio')),
      tras(C, evento('inicio'), evento('prompt')),
      tras(C, evento('inicio'), evento('permiso')),
      tras(C, evento('inicio'), evento('fin')),
      visto(tras(C, evento('inicio'), evento('fin'))),
      tras(C, evento('bucle-vuelta')),
    ]
    for (const estado of estados) {
      for (const dicho of ['idle', 'working', 'done', 'blocked', 'error', null] as const) {
        expect(aplicarSenal(estado, programa(dicho, dicho === 'blocked' ? 'auth' : null), T0)).toBe(estado)
      }
    }
  })

  test('con hooks rellena lo que el hook calla: antes de `inicio` y tras una interrupción', () => {
    // Confiar en la carpeta se pregunta antes de que exista la sesión.
    const confianza = tras(C, programa('blocked', 'permission'))
    expect(confianza).toMatchObject({ state: 'needs-you' })
    expect(aplicarSenal(confianza, evento('inicio'), T0)).toMatchObject({
      state: 'idle',
      source: 'hook',
      programa: null,
    })

    const cortado = tras(C, evento('inicio'), evento('prompt'), teclea('\x1b'), programa('idle'))
    expect(cortado).toMatchObject({ state: 'idle', source: 'sequence', conHooks: true, agentSession: AGENTE })
    expect(aplicarSenal(cortado, CAMPANA, T0)).toBe(cortado)
    const otra = aplicarSenal(cortado, evento('prompt'), T0)
    expect(otra).toMatchObject({ state: 'busy', source: 'hook' })
    expect(aplicarSenal(otra, programa('done'), T0)).toBe(otra)
    // Al salir Claude, lo siguiente empieza sin nada suyo.
    expect(aplicarSenal(cortado, evento('salida'), T0)).toMatchObject({ source: 'mark', programa: null })
  })
})

test('cada transición sube seq y pone la hora', () => {
  expect(tras(C, 7, evento('prompt'))).toMatchObject({ seq: 2, since: T0 + 7 })
})

test('lo público cumple el protocolo y no lleva lo interno', () => {
  for (const estado of [tras(C, evento('inicio')), tras(C, programa('blocked', 'auth'))]) {
    const publica = atencionPublica(estado)
    expect(sessionAttentionSchema.parse(publica)).toEqual(publica)
  }
})

describe('un menú que solo se ve en la pantalla', () => {
  const menu = (visible: boolean): Senal => ({ tipo: 'menu', visible })
  const ESPERA = { state: 'needs-you', source: 'sequence', reason: 'waiting' }

  test('necesita hasta que desaparece: ni mirarlo, ni teclear, ni un pitido lo cambian', () => {
    const puesto = tras(C, menu(true))
    expect(puesto).toMatchObject(ESPERA)
    expect(aplicarSenal(puesto, menu(true), T0)).toBe(puesto)
    expect(aplicarSenal(puesto, ENTRADA, T0)).toBe(puesto)
    expect(aplicarSenal(puesto, AVISO, T0)).toBe(puesto)
    expect(visto(puesto)).toMatchObject({ ...ESPERA, seen: true })
    expect(aplicarSenal(visto(puesto), menu(false), T0)).toMatchObject({ state: 'busy', source: 'mark', menu: false })
    expect(tras(C, menu(true), D(0))).toMatchObject({ state: 'idle', menu: false })
    expect(tras(menu(true), A)).toMatchObject({ state: 'idle', menu: false })
  })

  test('lo que el agente diga de sí mismo manda', () => {
    for (const dicho of [programa('working'), evento('inicio')]) {
      const estado = tras(C, dicho)
      expect(aplicarSenal(estado, menu(true), T0)).toBe(estado)
      expect(aplicarSenal(estado, menu(false), T0)).toBe(estado)
      expect(tras(C, menu(true), dicho)).toMatchObject({ state: estado.state, menu: false })
    }
    expect(sessionAttentionSchema.safeParse(atencionPublica(tras(C, menu(true)))).success).toBe(true)
  })
})
