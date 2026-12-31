import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  app: {
    isPackaged: true,
    getPath: vi.fn((name: string): string => (name === 'home' ? '/Users/duena-del-mac' : '/private/user-data')),
    relaunch: vi.fn(),
    quit: vi.fn(),
  },
  access: vi.fn<(path: string) => Promise<void>>(async () => undefined),
  chmod: vi.fn(async () => undefined),
  mkdir: vi.fn(async () => undefined),
  lstat: vi.fn<
    (path: string) => Promise<{
      isDirectory: () => boolean
      isFile: () => boolean
      isSymbolicLink: () => boolean
      nlink: number
      uid: number
      size: number
    }>
  >(async (path: string) => {
    if (path === '/private/user-data' || path.endsWith('/logs')) {
      return {
        isDirectory: () => true,
        isFile: () => false,
        isSymbolicLink: () => false,
        nlink: 1,
        uid: process.getuid?.() ?? 0,
        size: 0,
      }
    }
    throw Object.assign(new Error('missing'), { code: 'ENOENT' })
  }),
  realpath: vi.fn(async (path: string) => path),
  openHandle: {
    fd: 42,
    stat: vi.fn<() => Promise<{ isFile: () => boolean; nlink: number; uid: number }>>(async () => ({
      isFile: () => true,
      nlink: 1,
      uid: process.getuid?.() ?? 0,
    })),
    chmod: vi.fn(async () => undefined),
    close: vi.fn(async () => undefined),
  },
  open: vi.fn(),
  readdir: vi.fn<() => Promise<string[]>>(async () => []),
  readFile: vi.fn(async (path: string) => Buffer.from(path)),
  readDaemonBuild: vi.fn<() => Promise<string | null>>(async () => null),
  cerrarDaemon: vi.fn<() => Promise<string>>(),
  rename: vi.fn(async () => undefined),
  unlink: vi.fn(async () => undefined),
  isSocketLive: vi.fn<(path: string) => Promise<boolean>>(),
  socketPath: vi.fn((base: string) => `${base}/daemon-v3.sock`),
  child: {
    once: vi.fn(),
    unref: vi.fn(),
  },
  spawn: vi.fn(),
}))

vi.mock('electron', () => ({ app: mocks.app }))
vi.mock('node:fs/promises', () => ({
  access: mocks.access,
  chmod: mocks.chmod,
  lstat: mocks.lstat,
  mkdir: mocks.mkdir,
  open: mocks.open,
  readdir: mocks.readdir,
  readFile: mocks.readFile,
  realpath: mocks.realpath,
  rename: mocks.rename,
  unlink: mocks.unlink,
}))
vi.mock('node:child_process', () => ({ spawn: mocks.spawn }))
vi.mock('@estacion/protocol', () => ({
  isSocketLive: mocks.isSocketLive,
  readDaemonBuild: mocks.readDaemonBuild,
  socketPath: mocks.socketPath,
}))
vi.mock('../src/main/migracion-fi.js', () => ({
  carpetaDeEstacion: (appData: string) => `${appData}/@estacion/app`,
}))
vi.mock('../src/main/relevo-daemon.js', () => ({ cerrarDaemon: mocks.cerrarDaemon }))

import {
  actualizacionPendiente,
  daemonEnvironment,
  ensureDaemon,
  prepararDaemon,
  terminarActualizacion,
} from '../src/main/daemon-launcher.js'
import paquete from '../package.json'

describe('daemon-launcher empaquetado', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    // Como en los e2e y los smoke: HOME aislado, mientras Electron sigue diciendo la carpeta real.
    vi.stubEnv('HOME', '/Users/test')
    mocks.app.isPackaged = true
    mocks.spawn.mockReturnValue(mocks.child)
    mocks.open.mockResolvedValue(mocks.openHandle)
    mocks.lstat.mockImplementation(async (path: string) => {
      if (path === '/private/user-data' || path.endsWith('/logs')) {
        return {
          isDirectory: () => true,
          isFile: () => false,
          isSymbolicLink: () => false,
          nlink: 1,
          uid: process.getuid?.() ?? 0,
          size: 0,
        }
      }
      throw Object.assign(new Error('missing'), { code: 'ENOENT' })
    })
    mocks.realpath.mockImplementation(async (path: string) => path)
    mocks.readdir.mockResolvedValue([])
    mocks.isSocketLive.mockReset()
    mocks.child.once.mockReset()
    mocks.readFile.mockImplementation(async (path: string) => Buffer.from(path))
    mocks.readDaemonBuild.mockResolvedValue(null)
    mocks.cerrarDaemon.mockReset()
    Object.defineProperty(process, 'resourcesPath', {
      configurable: true,
      value: '/Applications/fi.app/Contents/Resources',
    })
    delete process.env.ESTACION_DAEMON_ENTRY
    delete process.env.ESTACION_CODEX_EXECUTABLE
  })

  afterEach(() => {
    vi.unstubAllEnvs()
    delete process.env.ESTACION_DAEMON_ENTRY
    delete process.env.ESTACION_CODEX_EXECUTABLE
  })

  test('pasa solo el entorno permitido y fija rutas controladas por el host', () => {
    const environment = daemonEnvironment('/private/data', '/private/codex', {
      HOME: '/Users/test',
      PATH: '/usr/bin:/bin',
      LC_CTYPE: 'UTF-8',
      OPENAI_API_KEY: 'secret',
      NODE_OPTIONS: '--require /tmp/inject.js',
      ESTACION_DAEMON_ENTRY: '/tmp/evil.mjs',
      RANDOM_UNSAFE_VALUE: 'no',
    })

    expect(environment).toEqual({
      HOME: '/Users/test',
      PATH: '/usr/bin:/bin',
      LC_CTYPE: 'UTF-8',
      OPENAI_API_KEY: 'secret',
      ELECTRON_RUN_AS_NODE: '1',
      FI_VERSION: paquete.version,
      ESTACION_USER_DATA_DIR: '/private/data',
      ESTACION_CODEX_EXECUTABLE: '/private/codex',
      ESTACION_CLAUDE_HELPER_ENTRY: '/Applications/fi.app/Contents/Resources/daemon/claude-helper.mjs',
    })

    expect(
      daemonEnvironment(
        '/private/data',
        '/private/codex',
        {},
        {
          chatDir: '/Users/test/.termd/chats',
          socketPath: '/Users/test/.termd/daemon.sock',
        },
      ),
    ).toMatchObject({
      ESTACION_LEGACY_CHAT_DIR: '/Users/test/.termd/chats',
      ESTACION_LEGACY_SOCKET_PATH: '/Users/test/.termd/daemon.sock',
    })
  })

  test('usa userData privado y no lanza nada si el socket ya está vivo', async () => {
    mocks.isSocketLive.mockResolvedValue(true)

    await expect(ensureDaemon()).resolves.toBe('/private/user-data/daemon-v3.sock')

    expect(mocks.mkdir).toHaveBeenCalledWith('/private/user-data', { recursive: true, mode: 0o700 })
    expect(mocks.chmod).toHaveBeenCalledWith('/private/user-data', 0o700)
    expect(mocks.socketPath).toHaveBeenCalledWith('/private/user-data')
    expect(mocks.spawn).not.toHaveBeenCalled()
  })

  test('ignora overrides empaquetados y arranca daemon y Codex desde Resources', async () => {
    process.env.ESTACION_DAEMON_ENTRY = '/tmp/evil.mjs'
    process.env.ESTACION_CODEX_EXECUTABLE = '/tmp/evil-codex'
    mocks.isSocketLive.mockResolvedValueOnce(false).mockResolvedValueOnce(true)

    await expect(ensureDaemon()).resolves.toBe('/private/user-data/daemon-v3.sock')

    const daemon = '/Applications/fi.app/Contents/Resources/daemon/termd.mjs'
    const codex =
      '/Applications/fi.app/Contents/Resources/daemon/node_modules/@openai/codex-darwin-arm64/vendor/aarch64-apple-darwin/bin/codex'
    expect(mocks.access).toHaveBeenCalledTimes(2)
    expect(mocks.access).toHaveBeenCalledWith(daemon)
    expect(mocks.access).toHaveBeenCalledWith('/Applications/fi.app/Contents/Resources/daemon/claude-helper.mjs')
    expect(mocks.spawn).toHaveBeenCalledWith(
      process.execPath,
      [daemon],
      expect.objectContaining({
        detached: true,
        stdio: ['ignore', 42, 42],
        env: expect.objectContaining({
          ELECTRON_RUN_AS_NODE: '1',
          ESTACION_USER_DATA_DIR: '/private/user-data',
          ESTACION_CODEX_EXECUTABLE: codex,
          ESTACION_DAEMON_BUILD: expect.stringMatching(/^[0-9a-f]{64}$/),
          ESTACION_LEGACY_CHAT_DIR: '/Users/test/.termd/chats',
          ESTACION_LEGACY_SOCKET_PATH: '/Users/test/.termd/daemon.sock',
        }),
      }),
    )
    expect(mocks.openHandle.chmod).toHaveBeenCalledWith(0o600)
  })

  test('con un HOME aislado no nombra nada de la carpeta real del usuario', async () => {
    mocks.isSocketLive.mockResolvedValueOnce(false).mockResolvedValueOnce(true)
    await ensureDaemon()

    const env: Record<string, string> = mocks.spawn.mock.calls[0]![2].env
    expect(Object.keys(env).filter((clave) => env[clave]!.includes('/Users/duena-del-mac'))).toEqual([])
  })

  test('serializa llamadas concurrentes para no lanzar dos daemons sobre el mismo socket', async () => {
    let resolveSocket!: (live: boolean) => void
    const firstProbe = new Promise<boolean>((resolve) => {
      resolveSocket = resolve
    })
    mocks.isSocketLive.mockReturnValueOnce(firstProbe).mockResolvedValueOnce(true)

    const first = ensureDaemon()
    const second = ensureDaemon()
    expect(second).toBe(first)
    await vi.waitFor(() => expect(mocks.isSocketLive).toHaveBeenCalledTimes(1))
    resolveSocket(false)

    await expect(Promise.all([first, second])).resolves.toEqual([
      '/private/user-data/daemon-v3.sock',
      '/private/user-data/daemon-v3.sock',
    ])
    expect(mocks.spawn).toHaveBeenCalledTimes(1)
    expect(mocks.open).toHaveBeenCalledTimes(1)
  })

  test('rechaza userData o logs que atraviesen symlinks antes de abrir el log', async () => {
    mocks.lstat.mockResolvedValueOnce({
      isDirectory: () => true,
      isFile: () => false,
      isSymbolicLink: () => true,
      nlink: 1,
      uid: process.getuid?.() ?? 0,
      size: 0,
    })
    await expect(ensureDaemon()).rejects.toThrow(/userData inseguro/)
    expect(mocks.open).not.toHaveBeenCalled()

    mocks.lstat.mockImplementation(async (path: string) => {
      if (path === '/private/user-data') {
        return {
          isDirectory: () => true,
          isFile: () => false,
          isSymbolicLink: () => false,
          nlink: 1,
          uid: process.getuid?.() ?? 0,
          size: 0,
        }
      }
      if (path.endsWith('/logs')) {
        return {
          isDirectory: () => true,
          isFile: () => false,
          isSymbolicLink: () => true,
          nlink: 1,
          uid: process.getuid?.() ?? 0,
          size: 0,
        }
      }
      throw Object.assign(new Error('missing'), { code: 'ENOENT' })
    })
    mocks.isSocketLive.mockResolvedValue(false)
    await expect(ensureDaemon()).rejects.toThrow(/directorio de logs del daemon inseguro/)
    expect(mocks.open).not.toHaveBeenCalled()
  })

  test('rechaza una ruta real distinta y un descriptor de log sustituido', async () => {
    mocks.realpath.mockImplementationOnce(async (path: string) => path).mockResolvedValueOnce('/private/otro-user-data')
    await expect(ensureDaemon()).rejects.toThrow(/userData no coincide con su ruta real/)

    mocks.realpath.mockImplementation(async (path: string) => path)
    mocks.isSocketLive.mockResolvedValueOnce(false)
    mocks.openHandle.stat.mockResolvedValueOnce({
      isFile: () => false,
      nlink: 1,
      uid: process.getuid?.() ?? 0,
    })
    await expect(ensureDaemon()).rejects.toThrow(/log del daemon inseguro después de abrir/)
    expect(mocks.openHandle.close).toHaveBeenCalled()
    expect(mocks.spawn).not.toHaveBeenCalled()
  })

  test('en desarrollo acepta overrides explícitos, pero nunca hereda variables de inyección Node', async () => {
    mocks.app.isPackaged = false
    process.env.NODE_ENV = 'test'
    process.env.ESTACION_DAEMON_ENTRY = './fixtures/daemon.mjs'
    process.env.ESTACION_CODEX_EXECUTABLE = './fixtures/codex'
    mocks.isSocketLive.mockResolvedValueOnce(false).mockResolvedValueOnce(true)

    await ensureDaemon()

    const daemon = expect.stringMatching(/fixtures\/daemon\.mjs$/)
    expect(mocks.access).toHaveBeenCalledTimes(2)
    expect(mocks.access).toHaveBeenCalledWith(daemon)
    expect(mocks.access).toHaveBeenCalledWith(expect.stringMatching(/packages\/daemon\/dist\/claude-helper\.mjs$/))
    expect(mocks.spawn).toHaveBeenCalledWith(
      process.execPath,
      [daemon],
      expect.objectContaining({ env: expect.not.objectContaining({ NODE_OPTIONS: expect.anything() }) }),
    )
  })

  test('bloquea una actualización mientras sigue vivo un daemon de otro major', async () => {
    mocks.readdir.mockResolvedValue(['daemon-v2.sock'])
    mocks.isSocketLive.mockResolvedValueOnce(false).mockResolvedValueOnce(true)

    await expect(ensureDaemon()).rejects.toThrow(/daemon incompatible activo/)
    expect(mocks.isSocketLive).toHaveBeenNthCalledWith(2, '/private/user-data/daemon-v2.sock')
    expect(mocks.spawn).not.toHaveBeenCalled()
  })

  test('un Codex ausente no impide arrancar el daemon compartido', async () => {
    const missingCodex = new Error('missing codex') as NodeJS.ErrnoException
    missingCodex.code = 'ENOENT'
    const daemon = '/Applications/fi.app/Contents/Resources/daemon/termd.mjs'
    const helper = '/Applications/fi.app/Contents/Resources/daemon/claude-helper.mjs'
    mocks.access.mockImplementation(async (path: string) => {
      if (path !== daemon && path !== helper) throw missingCodex
    })
    mocks.isSocketLive.mockResolvedValueOnce(false).mockResolvedValueOnce(true)

    await expect(ensureDaemon()).resolves.toBe('/private/user-data/daemon-v3.sock')
    expect(mocks.access).toHaveBeenCalledTimes(2)
    expect(mocks.access).toHaveBeenCalledWith(daemon)
    expect(mocks.access).toHaveBeenCalledWith(helper)
    expect(mocks.spawn).toHaveBeenCalledTimes(1)
  })
})

describe('relevo del daemon de otro build', () => {
  const SOCKET = '/private/user-data/daemon-v3.sock'
  const TERMD = '/Applications/fi.app/Contents/Resources/daemon/termd.mjs'
  const buildLanzado = () =>
    (mocks.spawn.mock.lastCall as unknown as [string, string[], { env: NodeJS.ProcessEnv }])[2].env
      .ESTACION_DAEMON_BUILD!

  beforeEach(() => {
    vi.clearAllMocks()
    mocks.app.isPackaged = true
    mocks.app.getPath.mockImplementation((name: string) =>
      name === 'home' ? '/Users/duena-del-mac' : '/private/user-data',
    )
    mocks.isSocketLive.mockReset().mockResolvedValue(true)
    mocks.child.once.mockReset()
    mocks.spawn.mockReset().mockReturnValue(mocks.child)
    mocks.open.mockResolvedValue(mocks.openHandle)
    mocks.readFile.mockReset().mockImplementation(async (path: string) => Buffer.from(path))
    mocks.readDaemonBuild.mockReset().mockResolvedValue(null)
    mocks.cerrarDaemon.mockReset()
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)
  })

  /** El daemon se cierra y el siguiente arranque encuentra el socket libre. */
  const alCerrar = () =>
    mocks.cerrarDaemon.mockImplementation(async () => {
      mocks.isSocketLive.mockResolvedValueOnce(false)
      return 'cerrado'
    })
  /** El build que esta app le pone a un daemon. */
  const buildActual = async () => {
    mocks.isSocketLive.mockResolvedValueOnce(false)
    await ensureDaemon()
    const build = buildLanzado()
    mocks.spawn.mockClear()
    return build
  }

  test('el build sale del contenido: el .app se reemplaza en la misma ruta', async () => {
    const antes = await buildActual()
    expect(await buildActual()).toBe(antes)
    mocks.readFile.mockImplementation(async (path: string) => Buffer.from(path === TERMD ? 'otro' : path))
    expect(await buildActual()).not.toBe(antes)
  })

  test('del mismo build: se conecta y no pregunta nada', async () => {
    mocks.readDaemonBuild.mockResolvedValue(await buildActual())
    await expect(prepararDaemon()).resolves.toBe(SOCKET)
    await expect(actualizacionPendiente()).resolves.toBe(false)
    await terminarActualizacion()
    expect(mocks.cerrarDaemon).not.toHaveBeenCalled()
    expect(mocks.spawn).not.toHaveBeenCalled()
  })

  test.each([null, 'otro'])('de otro build (%s) y libre: lo cierra y lanza el nuevo', async (registrado) => {
    mocks.readDaemonBuild.mockResolvedValue(registrado)
    alCerrar()
    await expect(prepararDaemon()).resolves.toBe(SOCKET)
    expect(mocks.cerrarDaemon).toHaveBeenCalledExactlyOnceWith(SOCKET, TERMD, { aunqueEsteOcupado: false })
    expect(mocks.spawn).toHaveBeenCalledOnce()
  })

  test.each(['ocupado', 'dudoso', 'no-cierra'])('%s: sigue conectado y lo deja pendiente', async (cierre) => {
    mocks.cerrarDaemon.mockResolvedValue(cierre)
    await expect(prepararDaemon()).resolves.toBe(SOCKET)
    expect(mocks.spawn).not.toHaveBeenCalled()
    await expect(actualizacionPendiente()).resolves.toBe(true)
  })

  test('si muere solo mientras se comprueba, lanza el nuevo', async () => {
    mocks.cerrarDaemon.mockImplementation(async () => {
      mocks.isSocketLive.mockResolvedValueOnce(false)
      return 'ocupado'
    })
    await expect(prepararDaemon()).resolves.toBe(SOCKET)
    expect(mocks.spawn).toHaveBeenCalledOnce()
  })

  test('sin daemon vivo, o sin archivos que comparar, no hay nada pendiente', async () => {
    mocks.isSocketLive.mockResolvedValueOnce(false)
    await expect(actualizacionPendiente()).resolves.toBe(false)
    mocks.readFile.mockRejectedValue(new Error('ENOENT'))
    await expect(actualizacionPendiente()).resolves.toBe(false)
    await expect(prepararDaemon()).resolves.toBe(SOCKET)
    expect(mocks.cerrarDaemon).not.toHaveBeenCalled()
  })

  test('dos arranques a la vez, o el supervisor en medio, comparten un solo relevo', async () => {
    let cerrar!: () => void
    mocks.cerrarDaemon.mockImplementation(
      () =>
        new Promise((resolver) => {
          cerrar = () => {
            mocks.isSocketLive.mockResolvedValueOnce(false)
            resolver('cerrado')
          }
        }),
    )
    const arranques = [prepararDaemon(), prepararDaemon(), ensureDaemon()]
    await vi.waitFor(() => expect(mocks.cerrarDaemon).toHaveBeenCalledOnce())
    cerrar()
    await expect(Promise.all(arranques)).resolves.toEqual([SOCKET, SOCKET, SOCKET])
    expect(mocks.cerrarDaemon).toHaveBeenCalledOnce()
    expect(mocks.spawn).toHaveBeenCalledOnce()
  })

  test('el usuario lo termina: cierra aunque esté ocupado, y si no puede lo explica', async () => {
    alCerrar()
    const terminando = terminarActualizacion()
    // El supervisor ve la caída y pide el daemon: no lanza otro por su cuenta.
    const supervisor = ensureDaemon()
    await Promise.all([terminando, supervisor])
    expect(mocks.cerrarDaemon).toHaveBeenCalledExactlyOnceWith(SOCKET, TERMD, { aunqueEsteOcupado: true })
    expect(mocks.spawn).toHaveBeenCalledOnce()

    mocks.cerrarDaemon.mockResolvedValue('no-cierra')
    await expect(terminarActualizacion()).rejects.toThrow('no terminó a tiempo')
    mocks.cerrarDaemon.mockResolvedValue('dudoso')
    await expect(terminarActualizacion()).rejects.toThrow('no cerró nada')
    expect(mocks.spawn).toHaveBeenCalledOnce()
  })

  test('un daemon que aún suelta el bloqueo no deja sin arrancar: se vuelve a lanzar', async () => {
    mocks.isSocketLive.mockReset().mockResolvedValue(false)
    mocks.child.once.mockImplementation((evento: string, avisar: (codigo: number) => void) => {
      if (evento !== 'exit') return
      if (mocks.spawn.mock.calls.length === 1) avisar(0)
      else mocks.isSocketLive.mockResolvedValue(true)
    })
    await expect(ensureDaemon()).resolves.toBe(SOCKET)
    expect(mocks.spawn).toHaveBeenCalledTimes(2)
  })

  test('en la carpeta de Estación, tras cerrarlo se vuelve a abrir la app para migrar los datos', async () => {
    const vieja = '/private/@estacion/app'
    mocks.app.getPath.mockImplementation(
      (name: string) => ({ home: '/Users/test', appData: '/private' })[name] ?? vieja,
    )
    const { isDirectory, uid } = { isDirectory: () => true, uid: process.getuid?.() ?? 0 }
    mocks.lstat.mockResolvedValue({
      isDirectory,
      uid,
      isFile: () => false,
      isSymbolicLink: () => false,
      nlink: 1,
      size: 0,
    })
    mocks.cerrarDaemon.mockResolvedValue('cerrado')
    // Módulo aparte: ese relevo se queda en curso para siempre.
    vi.resetModules()
    const aparte = await import('../src/main/daemon-launcher.js')
    void aparte.prepararDaemon()
    await vi.waitFor(() => expect(mocks.app.quit).toHaveBeenCalledOnce())
    expect(mocks.app.relaunch).toHaveBeenCalledOnce()
    void aparte.ensureDaemon()
    await new Promise((resolver) => setTimeout(resolver, 20))
    expect(mocks.spawn).not.toHaveBeenCalled()
  })
})
