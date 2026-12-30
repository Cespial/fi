import { describe, expect, it, test, vi } from 'vitest'
import {
  pendingNodePtyWriteBytes,
  PtyHost,
  PtyWriteQueueCompatibilityError,
  PtyWriteQueueOverloadedError,
} from '../src/pty-host.js'

/** Espera hasta que la salida acumulada contenga `needle`, o falla por timeout. */
function waitForOutput(host: PtyHost, needle: string, timeoutMs = 5000): Promise<string> {
  return new Promise((resolve, reject) => {
    let seen = ''
    const timer = setTimeout(
      () => reject(new Error(`no apareció ${JSON.stringify(needle)}; se vio: ${JSON.stringify(seen)}`)),
      timeoutMs,
    )
    host.onData((data) => {
      seen += data
      if (seen.includes(needle)) {
        clearTimeout(timer)
        resolve(seen)
      }
    })
  })
}

test('abre un shell y devuelve su salida', async () => {
  const host = new PtyHost({ cwd: process.cwd(), cols: 80, rows: 24 })
  const seen = waitForOutput(host, 'estacion-ok')
  host.write('echo estacion-ok\r')
  await expect(seen).resolves.toContain('estacion-ok')
  host.kill()
})

test('el contrato node-pty 1.1 mide buffer-offset y falla cerrado si cambia la forma', () => {
  expect(
    pendingNodePtyWriteBytes({
      _writeStream: {
        _writeQueue: [
          { buffer: Buffer.alloc(10), offset: 4 },
          { buffer: Buffer.alloc(3), offset: 0 },
        ],
      },
    }),
  ).toBe(9)
  expect(() => pendingNodePtyWriteBytes({ _writeStream: {} })).toThrow(PtyWriteQueueCompatibilityError)
  expect(() =>
    pendingNodePtyWriteBytes({ _writeStream: { _writeQueue: [{ buffer: Buffer.alloc(1), offset: 2 }] } }),
  ).toThrow(PtyWriteQueueCompatibilityError)
})

test.each([
  ['valor nulo', null],
  ['valor primitivo', 'pty'],
  ['stream nulo', { _writeStream: null }],
  ['cola que no es arreglo', { _writeStream: { _writeQueue: {} } }],
  ['tarea nula', { _writeStream: { _writeQueue: [null] } }],
  ['buffer que no es Buffer', { _writeStream: { _writeQueue: [{ buffer: 'x', offset: 0 }] } }],
  ['offset fraccional', { _writeStream: { _writeQueue: [{ buffer: Buffer.alloc(2), offset: 0.5 }] } }],
  ['offset negativo', { _writeStream: { _writeQueue: [{ buffer: Buffer.alloc(2), offset: -1 }] } }],
])('el contrato de backlog rechaza %s', (_name, value) => {
  expect(() => pendingNodePtyWriteBytes(value)).toThrow(PtyWriteQueueCompatibilityError)
})

test('valida el presupuesto de entrada antes de abrir el shell', () => {
  expect(() => new PtyHost({ cwd: process.cwd(), cols: 80, rows: 24, maxPendingInputBytes: 0 })).toThrow(
    /entero positivo/,
  )
  expect(() => new PtyHost({ cwd: process.cwd(), cols: 80, rows: 24, maxPendingInputBytes: 1.5 })).toThrow(
    /entero positivo/,
  )
})

test('kill es idempotente y las operaciones posteriores no reaniman la PTY', () => {
  const host = new PtyHost({ cwd: process.cwd(), cols: 80, rows: 24 })
  host.kill()
  host.kill()

  expect(host.alive).toBe(false)
  expect(host.pendingInputBytes()).toBe(0)
  expect(() => host.write('no ejecutar')).not.toThrow()
  expect(() => host.resize(120, 40)).not.toThrow()
})

test('acota la cola real cuando el child no lee y mata la PTY antes de copiar más', async () => {
  const maxPendingInputBytes = 64 * 1024
  const host = new PtyHost({ cwd: process.cwd(), cols: 80, rows: 24, maxPendingInputBytes })
  const ready = waitForOutput(host, 'READY')
  host.write('echo READY; exec sleep 30\r')
  await ready
  await vi.waitFor(() => expect(host.pendingInputBytes()).toBe(0), { timeout: 5_000 })

  let failure: unknown
  // Sin ceder al event loop, node-pty no puede completar sus fs.write. La cola
  // privada crece hasta el presupuesto, y el siguiente chunk debe fallar.
  for (let index = 0; index < 32 && failure === undefined; index++) {
    try {
      host.write(Buffer.alloc(4 * 1024))
    } catch (error) {
      failure = error
    }
  }
  expect(failure).toBeInstanceOf(PtyWriteQueueOverloadedError)
  expect(failure).toMatchObject({ maxPendingBytes: maxPendingInputBytes })
  await vi.waitFor(() => expect(host.alive).toBe(false), { timeout: 5_000 })
})

test('el shell arranca en el cwd indicado', async () => {
  const host = new PtyHost({ cwd: '/usr', cols: 80, rows: 24 })
  const seen = waitForOutput(host, '/usr')
  host.write('pwd\r')
  await expect(seen).resolves.toContain('/usr')
  host.kill()
})

test('inyecta variables de entorno al shell', async () => {
  const host = new PtyHost({
    cwd: process.cwd(),
    cols: 80,
    rows: 24,
    env: { ESTACION_TEST_VAR: 'valor-inyectado' },
  })
  const seen = waitForOutput(host, 'valor-inyectado')
  host.write('echo $ESTACION_TEST_VAR\r')
  await expect(seen).resolves.toContain('valor-inyectado')
  host.kill()
})

test('avisa al salir con el código de salida', async () => {
  const host = new PtyHost({ cwd: process.cwd(), cols: 80, rows: 24 })
  const onExit = vi.fn()
  host.onExit(onExit)
  host.write('exit 3\r')
  await vi.waitFor(() => expect(onExit).toHaveBeenCalledWith(3), { timeout: 5000 })
})

test('el redimensionado llega al shell', async () => {
  const host = new PtyHost({ cwd: process.cwd(), cols: 80, rows: 24 })
  host.resize(120, 40)
  const seen = waitForOutput(host, '120')
  host.write('tput cols\r')
  await expect(seen).resolves.toContain('120')
  host.kill()
})

test('ELECTRON_RUN_AS_NODE no se filtra al shell aunque el demonio lo tenga', async () => {
  process.env.ELECTRON_RUN_AS_NODE = '1'
  try {
    const host = new PtyHost({ cwd: process.cwd(), cols: 80, rows: 24 })
    // La aguja 'R__F' solo existe tras expandir la variable vacía: el eco del
    // comando tecleado contiene 'R_%s_F' y '$ELECTRON_RUN_AS_NODE', que no coinciden.
    const seen = waitForOutput(host, 'R__F')
    host.write('printf "R_%s_F\\n" "$ELECTRON_RUN_AS_NODE"\r')
    await expect(seen).resolves.toContain('R__F')
    host.kill()
  } finally {
    delete process.env.ELECTRON_RUN_AS_NODE
  }
})

describe('entorno de la PTY', () => {
  it('usa zsh y un locale UTF-8 seguro cuando el proceso no hereda SHELL/LANG', async () => {
    const previousShell = process.env.SHELL
    const previousLang = process.env.LANG
    delete process.env.SHELL
    delete process.env.LANG
    try {
      const host = new PtyHost({ cwd: process.cwd(), cols: 80, rows: 24 })
      const seen = waitForOutput(host, 'FALLBACK:en_US.UTF-8')
      host.write('printf "FALLBACK:%s\\n" "$LANG"\r')
      await expect(seen).resolves.toContain('FALLBACK:en_US.UTF-8')
      host.kill()
    } finally {
      if (previousShell === undefined) delete process.env.SHELL
      else process.env.SHELL = previousShell
      if (previousLang === undefined) delete process.env.LANG
      else process.env.LANG = previousLang
    }
  })

  it('exporta COLORTERM=truecolor y un LANG UTF-8', async () => {
    const host = new PtyHost({ cwd: process.cwd(), cols: 80, rows: 24 })
    let salida = ''
    host.onData((data) => {
      salida += data
    })
    host.write('printf "MARCA:%s:%s:FIN\\n" "$COLORTERM" "$LANG"\r')
    await vi.waitFor(
      () => {
        expect(salida).toMatch(/MARCA:truecolor:[^:]*UTF-8:FIN/)
      },
      { timeout: 10_000 },
    )
    host.kill()
  })

  it('no filtra los marcadores de sesión de Claude Code al shell', async () => {
    // Simula el caso real: a termd lo lanzó un Claude Code y su genealogía
    // vive en process.env. El shell del usuario debe nacer sin ella, o el
    // `claude` que corra dentro se creería sesión hija y apagaría sus
    // transcripts.
    vi.stubEnv('CLAUDE_CODE_CHILD_SESSION', '1')
    vi.stubEnv('CLAUDECODE', '1')
    try {
      const host = new PtyHost({ cwd: process.cwd(), cols: 80, rows: 24 })
      let salida = ''
      host.onData((data) => {
        salida += data
      })
      // `x` pegada a cada expansión: si la variable está vacía queda `x:x`,
      // sin ambigüedad con el eco del propio comando (que trae `$C...`, no
      // su valor).
      host.write('printf "GEN:%sx:%sx:FIN\\n" "$CLAUDE_CODE_CHILD_SESSION" "$CLAUDECODE"\r')
      await vi.waitFor(
        () => {
          expect(salida).toMatch(/GEN:x:x:FIN/)
        },
        { timeout: 10_000 },
      )
      host.kill()
    } finally {
      vi.unstubAllEnvs()
    }
  })
})
