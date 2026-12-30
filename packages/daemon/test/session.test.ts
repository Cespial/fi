import { expect, test, vi } from 'vitest'
import { MAX_PTY_COLUMNS, MAX_PTY_ROWS, SESSION_ID_LENGTH } from '@estacion/protocol'
import { Session, type SessionOptions } from '../src/session.js'

function options(overrides: Partial<SessionOptions> = {}): SessionOptions {
  return { cwd: process.cwd(), command: null, cols: 80, rows: 24, ...overrides }
}

test('genera un id de la longitud que exige el protocolo', () => {
  const session = new Session(options())
  expect(session.id).toHaveLength(SESSION_ID_LENGTH)
  expect(session.id).toMatch(/^[0-9a-f]+$/)
  session.dispose()
})

test('dos sesiones no comparten id', () => {
  const a = new Session(options())
  const b = new Session(options())
  expect(a.id).not.toBe(b.id)
  a.dispose()
  b.dispose()
})

test.each([
  { cols: 0 },
  { rows: 0 },
  { cols: 1.5 },
  { rows: Number.NaN },
  { cols: MAX_PTY_COLUMNS + 1 },
  { rows: MAX_PTY_ROWS + 1 },
])('rechaza geometría inválida antes de abrir la PTY: %j', (geometry) => {
  expect(() => new Session(options(geometry))).toThrow(RangeError)
})

test('rechaza un cwd inexistente antes de fabricar una sesión fantasma', () => {
  expect(() => new Session(options({ cwd: `/tmp/estacion-no-existe-${Date.now()}` }))).toThrow(
    /directorio de trabajo no existe/,
  )
})

test('info() refleja los metadatos y el estado de vida', () => {
  const session = new Session(options({ cwd: '/usr' }))
  const info = session.info()
  expect(info).toMatchObject({
    id: session.id,
    name: null,
    title: '',
    cwd: '/usr',
    liveCwd: '/usr',
    command: null,
    alive: true,
    exitCode: null,
  })
  expect(info.createdAt).toBeGreaterThan(0)
  session.dispose()
})

test('el snapshot contiene lo que salió por la PTY', async () => {
  const session = new Session(options())
  session.write('echo marca-en-snapshot\r')
  await vi.waitFor(
    async () => {
      expect(await session.snapshot()).toContain('marca-en-snapshot')
    },
    { timeout: 5000 },
  )
  session.dispose()
})

test('ejecuta el comando inicial dentro del shell', async () => {
  const session = new Session(options({ command: 'echo comando-inicial' }))
  await vi.waitFor(
    async () => {
      expect(await session.snapshot()).toContain('comando-inicial')
    },
    { timeout: 5000 },
  )
  session.dispose()
})

test('sin marca de prompt escribe el comando al vencer el plazo', async () => {
  const session = new Session(options({ command: 'echo sin-marca-$((40 + 2))', esperaPromptMs: 50 }))
  expect(session.pendingInputBytes()).toBeGreaterThan(0)
  await vi.waitFor(async () => expect(await session.snapshot()).toContain('sin-marca-42'), { timeout: 5000 })
  session.dispose()
})

test('la entrada que no cabe en el presupuesto suelta el comando en vez de perderse', () => {
  const session = new Session(options({ command: 'true', maxPendingInputBytes: 8, esperaPromptMs: 60_000 }))
  session.write('abc')
  expect(session.pendingInputBytes()).toBe(8)
  // `true\r` + `abc` ya llenan los 8 bytes: el siguiente lo rechaza PtyHost.
  expect(() => session.write('d')).toThrow(/backlog PTY/)
  session.dispose()
})

test.each(['kill', 'dispose', 'exit'] as const)('al morir por %s no queda ningún temporizador', async (via) => {
  const limpiar = vi.spyOn(globalThis, 'clearTimeout')
  const programar = vi.spyOn(globalThis, 'setTimeout')
  try {
    const session = new Session(options({ command: 'echo nunca', esperaPromptMs: 61_234 }))
    const plazo = programar.mock.results[programar.mock.calls.findIndex(([, ms]) => ms === 61_234)]!.value as unknown
    if (via === 'exit') {
      const salio = new Promise((resolve) => session.onExit(resolve))
      process.kill(session.pid, 'SIGKILL')
      await salio
    } else session[via]()
    expect(limpiar).toHaveBeenCalledWith(plazo)
    expect(session.pendingInputBytes()).toBe(0)
    session.dispose()
  } finally {
    limpiar.mockRestore()
    programar.mockRestore()
  }
})

test('al terminar el comando la sesión sigue viva en el prompt', async () => {
  const session = new Session(options({ command: 'echo primero' }))
  await vi.waitFor(
    async () => {
      expect(await session.snapshot()).toContain('primero')
    },
    { timeout: 5000 },
  )
  session.write('echo segundo\r')
  await vi.waitFor(
    async () => {
      expect(await session.snapshot()).toContain('segundo')
    },
    { timeout: 5000 },
  )
  expect(session.info().alive).toBe(true)
  session.dispose()
})

test('marca la salida con su código y deja de estar viva', async () => {
  const session = new Session(options())
  const onExit = vi.fn()
  session.onExit(onExit)
  session.write('exit 7\r')
  await vi.waitFor(() => expect(onExit).toHaveBeenCalledWith(7), { timeout: 5000 })
  expect(session.info()).toMatchObject({ alive: false, exitCode: 7 })
})

test('el título emitido por la PTY actualiza info().title', async () => {
  const session = new Session(options())
  session.write(`printf '\\033]2;titulo-de-prueba\\007'\r`)
  await vi.waitFor(() => expect(session.info().title).toBe('titulo-de-prueba'), { timeout: 5000 })
  session.dispose()
})

test('OSC 7 emitido por la PTY actualiza info().liveCwd', async () => {
  const session = new Session(options())
  session.write(`printf '\\033]7;file://Mac/usr\\033\\\\'\r`)
  await vi.waitFor(() => expect(session.info().liveCwd).toBe('/usr'), { timeout: 5000 })
  session.dispose()
})

test('rename congela el nombre y null lo descongela', () => {
  const session = new Session(options())
  session.rename('mio')
  expect(session.info().name).toBe('mio')
  session.rename(null)
  expect(session.info().name).toBeNull()
  session.dispose()
})

test('onMetaChange avisa de renombres y cambios de título', async () => {
  const session = new Session(options())
  const onMeta = vi.fn()
  session.onMetaChange(onMeta)
  session.rename('x')
  expect(onMeta).toHaveBeenCalledTimes(1)
  session.write(`printf '\\033]2;otro\\007'\r`)
  await vi.waitFor(() => expect(onMeta.mock.calls.length).toBeGreaterThanOrEqual(2), { timeout: 5000 })
  session.dispose()
})

test('las bajas de output y metadata dejan de recibir eventos', async () => {
  const session = new Session(options())
  const output = vi.fn()
  const metadata = vi.fn()
  const offOutput = session.onOutput(output)
  const offMetadata = session.onMetaChange(metadata)
  offOutput()
  offMetadata()

  session.rename('silencioso')
  session.write('echo salida-silenciosa\r')
  await vi.waitFor(async () => expect(await session.snapshot()).toContain('salida-silenciosa'), { timeout: 5_000 })
  expect(output).not.toHaveBeenCalled()
  expect(metadata).not.toHaveBeenCalled()
  session.dispose()
})

test('acepta bytes, reporta sus presupuestos y kill es idempotente', async () => {
  const session = new Session(options({ cols: 40, rows: 10 }))
  expect(session.cellCount()).toBe(400)
  expect(session.bufferCellBudget()).toBeGreaterThan(400)
  session.write(new Uint8Array(Buffer.from('echo bytes-ok\r')))
  await vi.waitFor(async () => expect(await session.snapshot()).toContain('bytes-ok'), { timeout: 5_000 })

  session.kill()
  session.kill()
  session.dispose()
})

test('resize rechaza geometría inválida sin cambiar la sesión', () => {
  const session = new Session(options())
  expect(() => session.resize(0, 24)).toThrow(RangeError)
  expect(() => session.resize(80, MAX_PTY_ROWS + 1)).toThrow(RangeError)
  expect(session.cellCount()).toBe(80 * 24)
  session.dispose()
})

// Sonda compartida por las dos pruebas de la regla «quién contesta CSI 6n».
// Corre en la PTY tal como `Session` la deja: modo canónico y con eco,
// porque el comando no nace como argv de un proceso sino tecleado en el
// prompt de un shell de login ya vivo. Dos trampas verificadas empíricamente
// en este repositorio (ver la prueba «bytes crudos ≥ 0x80» en
// ipc-server.test.ts):
// 1. En modo canónico el driver de la tty no entrega nada a un `read` hasta
//    ver un delimitador de línea. La respuesta a CSI 6n (`ESC[fila;colR`) no
//    lleva salto de línea, así que sin apagar icanon el `read` se queda
//    esperando para siempre aunque la respuesta ya haya llegado.
// 2. Con eco activo, la consulta y la respuesta se reflejan en la salida y
//    ensucian el snapshot.
// `stty -icanon -echo min 1 time 0` resuelve ambas ANTES de emitir la
// consulta: modo crudo, byte a byte, sin re-eco. `min 1 time 0` evita la
// trampa clásica de icanon (VMIN/VTIME reutilizan la ranura de VEOF/VEOL, así
// que apagar icanon sin fijarlos deja el read bloqueado esperando un número
// de bytes heredado de VEOF).
//
// El marcador de éxito NO puede ser un literal como "CPR-OK": `Session`
// teclea el comando completo en el prompt del shell, que lo re-eco antes de
// ejecutarlo, así que cualquier texto literal del propio comando ya aparece
// en el snapshot de inmediato — falso positivo comprobado empíricamente. Por
// eso el marcador se arma solo con lo que `read` capturó EN TIEMPO DE
// EJECUCIÓN (la fila;columna real, vía `$CPR`), nunca presente como texto en
// el código fuente de la sonda. Además se despoja el ESC y el '[' con
// `tr -cd` antes de imprimir: el snapshot pasa por el emulador propio del
// demonio, que interpretaría esos bytes como el inicio de OTRA secuencia de
// control en vez de guardarlos como texto plano.
const sondaCPR = `bash -c 'stty -icanon -echo min 1 time 0; printf "\\033[6n"; read -rs -d R -t 5 CPR; POS=$(printf "%s" "$CPR" | tr -cd "0-9;"); printf "\\r\\nRESP:%s:FIN\\r\\n" "$POS"'`

test('contesta la consulta de posición del cursor sin ningún visor enganchado', async () => {
  const session = new Session(options({ command: sondaCPR }))
  // Deliberadamente NO nos suscribimos a onOutput: hacerlo cuenta como visor
  // enganchado (#outputListeners.size > 0) y apagaría justo la ruta que
  // queremos probar. Se observa por snapshot.
  await vi.waitFor(
    async () => {
      // fila;columna reales, nunca vacío: sin la respuesta, `read` agota el
      // timeout de 5 s y POS queda vacío ("RESP::FIN").
      expect(await session.snapshot()).toMatch(/RESP:\d+;\d+:FIN/)
    },
    { timeout: 12_000, interval: 200 },
  )
  session.dispose()
})

test('no contesta la consulta de posición del cursor cuando hay un visor enganchado', async () => {
  const session = new Session(options({ command: sondaCPR }))
  // Un oyente de salida que no hace nada YA cuenta como visor enganchado
  // (#outputListeners.size > 0): es la señal exacta que usa Session para
  // callarse. No se usa para observar el resultado (eso sigue siendo el
  // snapshot) — solo para simular que hay un visor.
  session.onOutput(() => {})
  await vi.waitFor(
    async () => {
      // Nadie responde a la consulta (el demonio se calla porque hay "visor";
      // el visor simulado no existe de verdad y no contesta), así que `read`
      // agota el timeout de 5 s y el snapshot llega a mostrar "RESP::FIN" sin
      // dígitos — nunca matchea /RESP:\d+;\d+:FIN/.
      expect(await session.snapshot()).toContain('RESP::FIN')
    },
    { timeout: 12_000, interval: 200 },
  )
  session.dispose()
})

test('clearBuffer vacía el snapshot', async () => {
  const session = new Session(options())
  session.write('echo marca-que-se-borra\r')
  await vi.waitFor(
    async () => {
      expect(await session.snapshot()).toContain('marca-que-se-borra')
    },
    { timeout: 5000 },
  )
  session.clearBuffer()
  expect(await session.snapshot()).not.toContain('marca-que-se-borra')
  session.dispose()
})

test('prefill queda escrito en el prompt y no se ejecuta', async () => {
  const session = new Session(options({ prefill: 'echo escrito-$((40 + 2))', esperaPromptMs: 50 }))
  expect(session.pendingInputBytes()).toBe(24)
  await vi.waitFor(async () => expect(await session.snapshot()).toContain('escrito-$((40 + 2))'), { timeout: 5_000 })
  expect(await session.snapshot()).not.toContain('escrito-42')
  // Lo que se teclee después lo continúa: el Enter es del usuario.
  session.write('\r')
  await vi.waitFor(async () => expect(await session.snapshot()).toContain('escrito-42'), { timeout: 5_000 })
  session.dispose()
})

test('prefill respeta el tope de entrada pendiente', () => {
  const session = new Session(options({ prefill: 'abcdef', maxPendingInputBytes: 8, esperaPromptMs: 60_000 }))
  expect(() => session.write('123456789')).toThrow(/backlog PTY/)
  session.dispose()
})

test.each(['\r', 'echo tecleado-$((40 + 2))\r'])(
  'lo tecleado antes del prompt descarta el prefill: %j',
  async (tecla) => {
    const session = new Session(options({ prefill: 'echo escrito-$((40 + 2))', esperaPromptMs: 300 }))
    // Una respuesta del emulador no es el usuario: el prefill sigue.
    session.write('\x1b[0n')
    const antes = session.pendingInputBytes()
    expect(antes).toBeGreaterThanOrEqual(24)
    session.write(tecla)
    expect(session.pendingInputBytes()).toBe(antes - 24 + tecla.length)
    await new Promise((resolve) => setTimeout(resolve, 400))
    session.write('echo fin-$((1 + 1))\r')
    await vi.waitFor(async () => expect(await session.snapshot()).toContain('fin-2'), { timeout: 5_000 })
    const pantalla = await session.snapshot()
    expect(pantalla).not.toContain('escrito')
    expect(pantalla.includes('tecleado-42')).toBe(tecla !== '\r')
    session.dispose()
  },
)

test('nace con su token de señales y sin saber nada', async () => {
  const session = new Session(options({ command: 'echo "token=$FI_SENAL_TOKEN"' }))
  expect(session.tokenSenal).toMatch(/^[0-9a-f]{32}$/)
  expect(session.atencion()).toMatchObject({ id: session.id, state: 'unknown', source: 'none', seq: 0 })
  await vi.waitFor(async () => expect(await session.snapshot()).toContain(`token=${session.tokenSenal}`), {
    timeout: 5_000,
  })
  session.dispose()
})

test('un aviso del PTY pide atención; las respuestas automáticas no la responden, el teclado sí', async () => {
  const session = new Session(options())
  const cambio = vi.fn()
  const baja = session.onAtencion(cambio)
  session.write(`printf '\\033]9;hola\\007'\r`)
  await vi.waitFor(() => expect(session.atencion().state).toBe('needs-you'), { timeout: 5_000 })
  expect(cambio).toHaveBeenCalled()

  for (const automatica of ['\x1b[O', '\x1b[1;1R', '\x1b]11;rgb:0/0/0\x07', '\x1bP1$r0m\x1b\\', '']) {
    session.write(automatica)
    session.write(Buffer.from(automatica))
  }
  expect(session.atencion().state).toBe('needs-you')

  baja()
  cambio.mockClear()
  session.write(Buffer.from('s'))
  expect(session.atencion().state).not.toBe('needs-you')
  expect(cambio).not.toHaveBeenCalled()
  session.dispose()
})

test('al morir gana la muerte, no una marca que aún se estaba leyendo', async () => {
  const session = new Session(options())
  session.recibirSenal({ tipo: 'evento', evento: 'inicio', agente: null })
  session.write(`printf '\\033]133;C\\007'; exit 7\r`)
  await vi.waitFor(() => expect(session.atencion()).toMatchObject({ state: 'done', reason: 'command', exitCode: 7 }), {
    timeout: 5_000,
  })
  expect(session.viva).toBe(false)
  session.dispose()
})

test.each([false, true])(
  'un programa sin hooks detecta OSC 7501 y dice su estado (visor enganchado: %s)',
  async (visor) => {
    const session = new Session(options())
    const vista = vi.fn()
    if (visor) session.onOutput(vista)
    // Solo informa si la terminal contestó: es lo que hace Claude Code.
    session.write(
      `stty raw -echo; printf '\\033]7501;?\\033\\\\'; r=$(dd bs=1 count=8 2>/dev/null | od -An -c | tr -d ' \\n'); stty sane; ` +
        `case $r in *']7501;?'*) printf '\\033]7501;state=blocked:kind=permission:msg=c2VjcmV0bw==\\007';; esac; sleep 5\r`,
    )
    await vi.waitFor(
      () => expect(session.atencion()).toMatchObject({ state: 'needs-you', source: 'sequence', reason: 'permission' }),
      { timeout: 5_000 },
    )
    expect(JSON.stringify([session.atencion(), session.info()])).not.toMatch(/secreto|c2VjcmV0bw/)
    session.dispose()
  },
)

test.each([
  ['OSC 7501, sin visor', '\\033]7501;?\\007', false],
  ['OSC 7501, con visor', '\\033]7501;?\\007', true],
  ['DA', '\\033[c', false],
  ['DSR', '\\033[6n', false],
])('un archivo lleno de consultas no mata la sesión ni la llena de respuestas: %s', async (_caso, consulta, visor) => {
  // Con un tope pequeño, 4.000 consultas hacen lo que un archivo de megas con el normal.
  const command = `stty raw -echo; perl -e 'print "${consulta}" x 4000'; echo FIN-$((1+1)); sleep 30`
  const session = new Session(options({ command, maxPendingInputBytes: 20 * 1024 }))
  if (visor) session.onOutput(() => {})
  await vi.waitFor(async () => expect(await session.snapshot()).toContain('FIN-2'), { timeout: 10_000 })
  expect(session.viva).toBe(true)
  expect(session.pendingInputBytes()).toBeLessThanOrEqual(16 * 1024)
  // Y sigue admitiendo lo que escriba el usuario.
  expect(() => session.write('x'.repeat(1024))).not.toThrow()
  session.dispose()
})

test.each(['\x1b[?1;2c', '\x1b[24;80R', '\x1b[?2026;2$y', '\x1b]11;rgb:0000/0000/0000\x1b\\', '\x1bP1$r0m\x1b\\'])(
  'las respuestas del visor tampoco la matan: %j',
  async (respuesta) => {
    const session = new Session(
      options({ command: 'stty raw -echo; echo LISTO-$((1+1)); sleep 30', maxPendingInputBytes: 20 * 1024 }),
    )
    await vi.waitFor(async () => expect(await session.snapshot()).toContain('LISTO-2'), { timeout: 10_000 })
    for (let i = 0; i < 6_000; i++) session.write(i % 2 === 0 ? respuesta : Buffer.from(respuesta))
    expect(session.viva).toBe(true)
    expect(session.pendingInputBytes()).toBeLessThanOrEqual(16 * 1024)
    // Un pegado también empieza por ESC, y ese no se descarta en silencio.
    expect(() => session.write(`\x1b[200~${'x'.repeat(20 * 1024)}\x1b[201~`)).toThrow(/backlog PTY/)
    session.dispose()
  },
)
