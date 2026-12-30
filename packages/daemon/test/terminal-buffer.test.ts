import { expect, test, describe, it, vi } from 'vitest'
import {
  SnapshotBudgetExceededError,
  TerminalBuffer,
  parseOsc7,
  sanitizeTerminalTitle,
} from '../src/terminal-buffer.js'
import { LINEAS_DE_SCROLLBACK, MAX_SESSION_METADATA_LENGTH } from '@estacion/protocol'

test('serializa el texto escrito', async () => {
  const buffer = new TerminalBuffer(80, 24)
  buffer.write('hola mundo')
  expect(await buffer.serialize()).toContain('hola mundo')
  buffer.dispose()
})

test('serializa inmediatamente después de escribir, sin perder nada', async () => {
  const buffer = new TerminalBuffer(80, 24)
  for (let i = 0; i < 200; i++) buffer.write(`linea-${i}\r\n`)
  const snapshot = await buffer.serialize()
  expect(snapshot).toContain('linea-199')
  buffer.dispose()
})

test('conserva las secuencias de color en el snapshot', async () => {
  const buffer = new TerminalBuffer(80, 24)
  buffer.write('\u001b[31mrojo\u001b[0m')
  const snapshot = await buffer.serialize()
  expect(snapshot).toContain('rojo')
  expect(snapshot).toContain('\u001b[')
  buffer.dispose()
})

test('rechaza en preflight un snapshot multibyte/SGR antes de superar el presupuesto', async () => {
  const buffer = new TerminalBuffer(80, 24)
  buffer.write(Array.from({ length: 80 }, (_, index) => `\u001b[38;5;${index % 16}m😀`).join(''))
  await expect(buffer.serialize(16_000)).rejects.toBeInstanceOf(SnapshotBudgetExceededError)

  // El rechazo no corrompe ni vacía el buffer; con un presupuesto suficiente
  // se obtiene el mismo contenido y la codificación multibyte intacta.
  const snapshot = await buffer.serialize(1024 * 1024)
  expect(snapshot).toContain('😀')
  expect(snapshot).toContain('\u001b[')
  buffer.dispose()
})

test('respeta el borrado de pantalla', async () => {
  const buffer = new TerminalBuffer(80, 24)
  buffer.write('antes')
  buffer.write('\u001b[2J\u001b[H')
  buffer.write('despues')
  const snapshot = await buffer.serialize()
  expect(snapshot).toContain('despues')
  expect(snapshot).not.toContain('antes')
  buffer.dispose()
})

test('el redimensionado no descarta el contenido', async () => {
  const buffer = new TerminalBuffer(80, 24)
  buffer.write('contenido previo\r\n')
  buffer.resize(120, 40)
  expect(await buffer.serialize()).toContain('contenido previo')
  buffer.dispose()
})

test('avisa del título cuando llega OSC 2', async () => {
  const buffer = new TerminalBuffer(80, 24)
  const titulos: string[] = []
  buffer.onTitleChange((t) => titulos.push(t))
  buffer.write('\u001b]2;claude\u0007')
  await buffer.serialize() // vacía la cola de escritura
  expect(titulos).toEqual(['claude'])
  buffer.dispose()
})

test('OSC 0 también fija el título', async () => {
  const buffer = new TerminalBuffer(80, 24)
  const titulos: string[] = []
  buffer.onTitleChange((t) => titulos.push(t))
  buffer.write('\u001b]0;vim\u0007')
  await buffer.serialize()
  expect(titulos).toEqual(['vim'])
  buffer.dispose()
})

test('OSC title no puede exceder SessionInfo ni conservar controles', async () => {
  const buffer = new TerminalBuffer(80, 24)
  const titulos: string[] = []
  buffer.onTitleChange((title) => titulos.push(title))
  buffer.write(`\u001b]0;a\nb${'x'.repeat(MAX_SESSION_METADATA_LENGTH + 100)}\u0007`)
  await buffer.serialize()
  expect(titulos).toHaveLength(1)
  expect(titulos[0]).toHaveLength(MAX_SESSION_METADATA_LENGTH)
  expect(titulos[0]).not.toContain('\n')
  expect(sanitizeTerminalTitle(`ok\u0000mal`)).toBe('okmal')
  buffer.dispose()
})

test('OSC 7 con file:// avisa del cwd decodificado', async () => {
  const buffer = new TerminalBuffer(80, 24)
  const cwds: string[] = []
  buffer.onCwdChange((c) => cwds.push(c))
  buffer.write('\u001b]7;file://Mac/Users/x/con%20espacio\u001b\\')
  await buffer.serialize()
  expect(cwds).toEqual(['/Users/x/con espacio'])
  buffer.dispose()
})

test('OSC 7 malformado se ignora sin romper el flujo', async () => {
  const buffer = new TerminalBuffer(80, 24)
  const cwds: string[] = []
  buffer.onCwdChange((c) => cwds.push(c))
  buffer.write('\u001b]7;no-es-una-url\u001b\\')
  buffer.write('\u001b]7;file://sin-barra-de-ruta\u001b\\')
  buffer.write('hola')
  const snapshot = await buffer.serialize()
  expect(cwds).toEqual([])
  expect(snapshot).toContain('hola')
  buffer.dispose()
})

test('parseOsc7: porcentaje ilegible cae a la ruta cruda', () => {
  expect(parseOsc7('file://h/tmp/%zz')).toBe('/tmp/%zz')
  expect(parseOsc7('file://h/ok')).toBe('/ok')
  expect(parseOsc7('otra-cosa')).toBeNull()
  expect(parseOsc7(`file://h/${'x'.repeat(MAX_SESSION_METADATA_LENGTH)}`)).toBeNull()
  expect(parseOsc7('file://h/tmp/%00secreto')).toBeNull()
  expect(parseOsc7('file://host')).toBeNull()
  expect(parseOsc7('file://h/ruta\u007fprivada')).toBeNull()
  expect(parseOsc7('file://h/ruta\nprivada')).toBeNull()
})

test.each([0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY])(
  'rechaza un presupuesto de snapshot inválido: %s',
  async (maxBytes) => {
    const buffer = new TerminalBuffer(80, 24)
    await expect(buffer.serialize(maxBytes)).rejects.toThrow(RangeError)
    buffer.dispose()
  },
)

test('presupuesta y serializa también la pantalla alternativa', async () => {
  const buffer = new TerminalBuffer(40, 10)
  buffer.write('pantalla-normal')
  buffer.write('\u001b[?1049h')
  buffer.write('\u001b[32mpantalla-alternativa\u001b[0m')

  await expect(buffer.serialize(1_000)).rejects.toBeInstanceOf(SnapshotBudgetExceededError)
  const snapshot = await buffer.serialize(256 * 1024)
  expect(snapshot).toContain('pantalla-alternativa')
  buffer.dispose()
})

test('las bajas de metadatos y respuestas dejan de invocar sus listeners', async () => {
  const buffer = new TerminalBuffer(80, 24)
  const titles: string[] = []
  const cwds: string[] = []
  const responses: string[] = []
  const offTitle = buffer.onTitleChange((title) => titles.push(title))
  const offCwd = buffer.onCwdChange((cwd) => cwds.push(cwd))
  const offResponse = buffer.onResponse((data) => responses.push(data))
  offTitle()
  offCwd()
  offResponse()

  await new Promise<void>((resolve) =>
    buffer.write('\u001b]2;ignorado\u0007\u001b]7;file://host/tmp\u001b\\\u001b[6n', resolve),
  )
  expect(titles).toEqual([])
  expect(cwds).toEqual([])
  expect(responses).toEqual([])
  buffer.dispose()
})

test('reset deja el snapshot sin el contenido previo', async () => {
  const buffer = new TerminalBuffer(80, 24)
  buffer.write('secreto-previo\r\n')
  expect(await buffer.serialize()).toContain('secreto-previo')
  buffer.reset()
  expect(await buffer.serialize()).not.toContain('secreto-previo')
  buffer.dispose()
})

describe('respuestas del emulador', () => {
  it('genera la respuesta a una consulta de posición del cursor', async () => {
    const buffer = new TerminalBuffer(80, 24)
    const respuestas: string[] = []
    buffer.onResponse((data) => {
      respuestas.push(data)
    })
    buffer.write('hola')
    // CSI 6n: «¿dónde está el cursor?». La respuesta es CSI fila;columna R.
    await new Promise<void>((resolve) => buffer.write('\x1b[6n', resolve))
    expect(respuestas.join('')).toMatch(new RegExp(`${String.fromCharCode(27)}\\[\\d+;\\d+R`))
    buffer.dispose()
  })

  it('no inventa respuestas para texto normal', async () => {
    const buffer = new TerminalBuffer(80, 24)
    const respuestas: string[] = []
    buffer.onResponse((data) => {
      respuestas.push(data)
    })
    await new Promise<void>((resolve) => buffer.write('solo texto\r\n', resolve))
    expect(respuestas).toEqual([])
    buffer.dispose()
  })
})

test('contesta la detección de OSC 7501 en orden con las demás consultas, y la marca como suya', async () => {
  const buffer = new TerminalBuffer(80, 24)
  const respuestas: unknown[] = []
  buffer.onResponse((data, propia) => respuestas.push([data, propia]))
  // Un informe, o el eco de la propia respuesta, no se contesta.
  buffer.write('\x1b]7501;?\x1b\\\x1b[c\x1b]7501;state=idle\x07\x1b]7501;?:states=idle\x07')
  await buffer.serialize()
  expect(respuestas).toEqual([
    ['\x1b]7501;?:states=idle,working,done,blocked,error:kinds=permission,question,auth\x1b\\', true],
    [expect.stringContaining('\x1b[?'), false],
  ])
  buffer.dispose()
})

test('la detección de OSC 7501 se contesta como mucho una vez por segundo', async () => {
  vi.useFakeTimers({ toFake: ['performance'] })
  const buffer = new TerminalBuffer(80, 24)
  const respuesta = vi.fn()
  buffer.onResponse(respuesta)
  const preguntar = () => new Promise<void>((resolve) => buffer.write('\x1b]7501;?\x07'.repeat(1_000), resolve))
  await preguntar()
  vi.advanceTimersByTime(999)
  await preguntar()
  expect(respuesta).toHaveBeenCalledTimes(1)
  vi.advanceTimersByTime(1)
  await preguntar()
  expect(respuesta).toHaveBeenCalledTimes(2)
  buffer.dispose()
  vi.useRealTimers()
})

describe('scrollback', () => {
  it('conserva LINEAS_DE_SCROLLBACK líneas en el snapshot', async () => {
    const buffer = new TerminalBuffer(80, 24)
    // Escribe LINEAS_DE_SCROLLBACK + 1000 líneas para llenar completamente el
    // buffer y forzar el recorte por scrollback.
    const lineasEscritas = LINEAS_DE_SCROLLBACK + 1000
    for (let i = 0; i < lineasEscritas; i++) buffer.write(`linea-${i}\r\n`)
    const snapshot = await buffer.serialize()
    // El emulador retiene scrollback + rows líneas: con 24 filas, el conteo
    // debe ser LINEAS_DE_SCROLLBACK (más o menos el viewport). Si alguien
    // redujera LINEAS_DE_SCROLLBACK a 1.000, el conteo caería a ~1.024,
    // fallaría esta expectativa, y la regresión sería detectada.
    const lineasEnSnapshot = snapshot.match(/linea-\d+/g)?.length ?? 0
    expect(lineasEnSnapshot).toBeGreaterThanOrEqual(9976) // Conservador para 10.000
    expect(lineasEnSnapshot).toBeLessThanOrEqual(10024)
    // Verifica que la última línea escrita sí está presente.
    expect(snapshot).toContain(`linea-${lineasEscritas - 1}`)
    buffer.dispose()
  })
})

describe('señales de atención', () => {
  async function senalesDe(datos: string): Promise<unknown[]> {
    const buffer = new TerminalBuffer(80, 24)
    const senales: unknown[] = []
    buffer.onSenal((senal) => senales.push(senal))
    buffer.write(datos)
    await buffer.serialize()
    buffer.dispose()
    return senales
  }

  test.each<[string, string, unknown[]]>([
    ['OSC 9 es un aviso sin su texto', '\x1b]9;hola\x07', [{ tipo: 'aviso' }]],
    ['OSC 9;4 es progreso', '\x1b]9;4;1;50\x07\x1b]9;4;0\x1b\\', [1, 0].map((valor) => ({ tipo: 'progreso', valor }))],
    ['OSC 9;4 con un estado inválido no es nada', '\x1b]9;4;7\x07\x1b]9;4;12\x07', []],
    ['OSC 777 notify', '\x1b]777;notify;titulo;cuerpo\x07', [{ tipo: 'aviso' }]],
    ['OSC 777 de otra cosa', '\x1b]777;precmd\x07', []],
    ['BEL suelto', 'a\x07b', [{ tipo: 'campana' }]],
    ['el BEL que cierra un título no pita', '\x1b]0;titulo\x07', []],
    [
      'OSC 133',
      '\x1b]133;A;k=v\x07\x1b]133;C\x07\x1b]133;D;42\x07',
      [
        { tipo: 'marca', marca: 'A' },
        { tipo: 'marca', marca: 'C' },
        { tipo: 'marca', marca: 'D', exit: 42 },
      ],
    ],
    [
      'OSC 133 con código ausente o fuera de rango',
      '\x1b]133;D\x07\x1b]133;D;999\x07',
      [null, null].map((exit) => ({ tipo: 'marca', marca: 'D', exit })),
    ],
    ['OSC 133 ajeno', '\x1b]133;B\x07\x1b]133;Cola\x07\x1b]133;\x07', []],
  ])('%s', async (_nombre, datos, esperado) => {
    expect(await senalesDe(datos)).toEqual(esperado)
  })

  const programa = (estado: string | null, motivo: string | null = null) => ({
    tipo: 'programa',
    resumen: estado === null ? null : { estado, motivo },
  })
  test.each<[string, string, unknown[]]>([
    [
      'OSC 7501 sin su texto',
      '\x1b]7501;state=working:app=x:msg=aG9sYQ==\x1b\\\x1b]7501;state=blocked:kind=auth\x07',
      [programa('working'), programa('blocked', 'auth')],
    ],
    ['OSC 7501 inválido no es nada', '\x1b]7501;state=paused\x07\x1b]7501;state=done:msg=a\x07', []],
    [
      'el terminal entero reiniciado (RIS) los borra',
      '\x1b]7501;state=done\x07\x1bc',
      [programa('done'), programa(null)],
    ],
    ['un reinicio suave (DECSTR), no', '\x1b]7501;state=done\x07\x1b[!p', [programa('done')]],
    ['la pantalla alternativa, tampoco', '\x1b]7501;state=done\x07\x1b[?1049h\x1b[?1049l', [programa('done')]],
    [
      'el prompt suelta el bloqueo de un hijo que nadie retiró',
      '\x1b]7501;state=blocked:id=a\x07\x1b]133;D;0\x07\x1b]133;C\x07\x1b]7501;state=working\x07',
      [programa('blocked'), { tipo: 'marca', marca: 'D', exit: 0 }, { tipo: 'marca', marca: 'C' }, programa('working')],
    ],
    [
      'lo terminado no sobrevive a la orden siguiente',
      '\x1b]7501;state=done:id=a\x07\x1b]133;C\x07\x1b]7501;state=idle:id=b\x07',
      [programa('done'), { tipo: 'marca', marca: 'C' }, programa('idle')],
    ],
  ])('%s', async (_nombre, datos, esperado) => {
    expect(await senalesDe(datos)).toEqual(esperado)
  })

  test('la baja deja de recibir', async () => {
    const buffer = new TerminalBuffer(80, 24)
    const senal = vi.fn()
    const baja = buffer.onSenal(senal)
    buffer.write('\x07')
    await buffer.serialize()
    baja()
    buffer.write('\x07')
    await buffer.serialize()
    expect(senal).toHaveBeenCalledOnce()
    buffer.dispose()
  })
})
