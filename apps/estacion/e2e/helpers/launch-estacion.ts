import { execFile } from 'node:child_process'
import { constants } from 'node:fs'
import { access, appendFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { _electron, type ElectronApplication, type Page } from '@playwright/test'
import { EJECUTABLE } from './preparar-electron.js'

const E2E_DIR = dirname(fileURLToPath(import.meta.url))
const REPOSITORY_ROOT = resolve(E2E_DIR, '../../../..')
const MAIN_ENTRY = join(REPOSITORY_ROOT, 'apps/estacion/out/main/index.js')
const DAEMON_ENTRY = join(REPOSITORY_ROOT, 'apps/estacion/e2e/daemon-entry.mjs')
const FAKE_DAEMON_ENTRY = join(REPOSITORY_ROOT, 'apps/estacion/e2e/dist/fake-termd.mjs')
const SIN_MOLESTAR = EJECUTABLE === undefined ? [] : ['-r', join(E2E_DIR, 'sin-molestar.cjs')]
const CODEX_EXECUTABLE = join(
  REPOSITORY_ROOT,
  'node_modules/@openai/codex-darwin-arm64/vendor/aarch64-apple-darwin/bin/codex',
)

/** El panel con foco: las demás terminales siguen montadas, ocultas o a su lado. */
export const PANEL = '.panel-caja:not(.panel-sin-foco)'

const DICTADO_FALSO = 'dictado-falso'
const DAEMON_PID_FILE = 'e2e-daemon.pid'
const EXIT_TIMEOUT_MS = 5_000
const VENTANAS_TIMEOUT_MS = 10_000
/**
 * Con las ventanas ya cerradas y todo lo de fi soltado, Electron todavía apaga su
 * propio proceso: 0,2 s de ordinario, pero 9,4 s medidos con el Mac cargado. Lo mismo que se le da para arrancar.
 */
const ELECTRON_EXIT_TIMEOUT_MS = 30_000
const execFileAsync = promisify(execFile)

function environmentFor(home: string): Record<string, string> {
  const inherited = process.env
  return {
    HOME: home,
    USER: inherited.USER ?? 'estacion-e2e',
    LOGNAME: inherited.LOGNAME ?? inherited.USER ?? 'estacion-e2e',
    SHELL: '/bin/zsh',
    PATH: '/usr/bin:/bin:/usr/sbin:/sbin',
    TMPDIR: inherited.TMPDIR ?? tmpdir(),
    LANG: 'en_US.UTF-8',
    NODE_ENV: 'test',
    ESTACION_DAEMON_ENTRY: DAEMON_ENTRY,
    ESTACION_CODEX_EXECUTABLE: CODEX_EXECUTABLE,
  }
}

async function assertBuildExists(daemonEntry: string): Promise<void> {
  try {
    await Promise.all([
      access(MAIN_ENTRY, constants.R_OK),
      access(daemonEntry, constants.R_OK),
      access(CODEX_EXECUTABLE, constants.X_OK),
      access(join(REPOSITORY_ROOT, 'packages/daemon/dist/termd.mjs'), constants.R_OK),
    ])
  } catch (error) {
    throw new Error('faltan artefactos E2E; ejecuta `npm run build` antes de Playwright', { cause: error })
  }
}

async function initializeGitRepository(projectRoot: string): Promise<void> {
  await mkdir(projectRoot, { recursive: true, mode: 0o700 })
  await writeFile(join(projectRoot, 'README.md'), '# Proyecto E2E aislado\n', { mode: 0o600 })
  await execFileAsync('/usr/bin/git', ['init', '-q', projectRoot])
  await execFileAsync('/usr/bin/git', ['-C', projectRoot, 'config', 'user.name', 'Estación E2E'])
  await execFileAsync('/usr/bin/git', ['-C', projectRoot, 'config', 'user.email', 'e2e@estacion.invalid'])
  await execFileAsync('/usr/bin/git', ['-C', projectRoot, 'add', 'README.md'])
  await execFileAsync('/usr/bin/git', ['-C', projectRoot, 'commit', '-qm', 'baseline E2E'])
}

async function processExists(pid: number): Promise<boolean> {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}

async function stopDaemon(userData: string): Promise<void> {
  let pid: number
  try {
    pid = Number.parseInt(await readFile(join(userData, DAEMON_PID_FILE), 'utf8'), 10)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
    throw error
  }
  if (!Number.isSafeInteger(pid) || pid <= 1) {
    throw new Error(`PID de daemon E2E inválido: ${String(pid)}`)
  }

  if (!(await processExists(pid))) return
  process.kill(pid, 'SIGTERM')
  const deadline = Date.now() + EXIT_TIMEOUT_MS
  while (Date.now() < deadline) {
    if (!(await processExists(pid))) return
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 50))
  }

  // Un daemon atascado no debe contaminar las ejecuciones siguientes. Este
  // PID viene de un archivo privado escrito por nuestro wrapper, no de entrada
  // del usuario ni de una búsqueda amplia de procesos.
  process.kill(pid, 'SIGKILL')
}

async function readDaemonPid(userData: string): Promise<number> {
  const pid = Number.parseInt(await readFile(join(userData, DAEMON_PID_FILE), 'utf8'), 10)
  if (!Number.isSafeInteger(pid) || pid <= 1) throw new Error(`PID de daemon E2E inválido: ${String(pid)}`)
  return pid
}

async function crashAndWaitForReplacement(userData: string): Promise<void> {
  const original = await within(readDaemonPid(userData), EXIT_TIMEOUT_MS, 'el PID inicial del daemon E2E')
  if (await processExists(original)) process.kill(original, 'SIGKILL')
  const deadline = Date.now() + 20_000
  while (Date.now() < deadline) {
    try {
      const replacement = await readDaemonPid(userData)
      if (replacement !== original && (await processExists(replacement))) return
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 100))
  }
  throw new Error('el supervisor no reemplazó el daemon E2E después del crash')
}

async function within<T>(promise: Promise<T>, timeoutMs: number, description: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error(`timeout esperando ${description}`)), timeoutMs)
      }),
    ])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

export interface EstacionE2E {
  electronApp: ElectronApplication
  page: Page
  projectRoot: string
  crashDaemon: () => Promise<void>
  close: () => Promise<number | null>
  /** Como un reinicio del Mac: sale fi, muere el daemon y se vuelve a abrir con el mismo HOME. */
  reiniciar: () => Promise<EstacionE2E>
  /** Sale fi y se vuelve a abrir; el daemon sigue vivo. `entretanto` corre con la app cerrada. */
  reabrir: (entretanto?: () => Promise<void>) => Promise<EstacionE2E>
}

/** Una acción del menú, por el mismo canal que usa el menú nativo. */
export async function menu({ electronApp }: Pick<EstacionE2E, 'electronApp'>, accion: string): Promise<void> {
  await electronApp.evaluate(
    ({ BrowserWindow }, valor) => BrowserWindow.getAllWindows()[0]!.webContents.send('estacion:menu', valor),
    accion,
  )
}

/** Un robot pulsa antes que una persona: a menos de 300 ms, el mismo Enter es el segundo toque del que cerró la franja. */
export const otroEnter = async (page: Page): Promise<void> => {
  await page.waitForTimeout(350)
  await page.keyboard.press('Enter')
}

export interface LaunchEstacionOptions {
  provider?: 'production' | 'fake'
  /** Enciende la vista de chat propia, oculta por defecto. */
  chatPropio?: boolean
  /** Resto de `config.json` del HOME aislado. */
  config?: Record<string, unknown>
  /** `.zshrc` del HOME aislado: la primera terminal se abre sola y ya lo lee. */
  zshrc?: string
  /** Guion que hace de `fi-dictado`. Sin él no se ofrece dictar: las pruebas nunca abren el micrófono. */
  dictado?: string
}

export async function launchEstacion(options: LaunchEstacionOptions = {}): Promise<EstacionE2E> {
  if (process.platform !== 'darwin' || process.arch !== 'arm64') {
    throw new Error('el gate Electron v1 requiere macOS Apple Silicon')
  }
  const daemonEntry = options.provider === 'fake' ? FAKE_DAEMON_ENTRY : DAEMON_ENTRY
  await assertBuildExists(daemonEntry)

  return await arrancar(await prepararHome(options), daemonEntry)
}

async function prepararHome(options: LaunchEstacionOptions): Promise<string> {
  // AF_UNIX en macOS limita el pathname del socket. `tmpdir()` apunta a una
  // ruta /private/var/folders/... demasiado larga una vez añadido
  // daemon versionado; /tmp mantiene el aislamiento sin rebasar ese límite.
  const temporaryRoot = await mkdtemp('/tmp/estacion-e2e-')
  const projectRoot = join(temporaryRoot, 'project')
  const userData = join(temporaryRoot, 'user-data')
  await initializeGitRepository(projectRoot)
  await mkdir(userData, { recursive: true, mode: 0o700 })
  // HOME es el proyecto: lo que no es suyo se excluye para no ensuciar `git status`.
  await appendFile(join(projectRoot, '.git/info/exclude'), '.zshrc\n.zsh_*\n.termd\n.fi\nLibrary\ndictado*\n')
  if (options.zshrc !== undefined) await writeFile(join(projectRoot, '.zshrc'), options.zshrc)
  if (options.dictado !== undefined) {
    await writeFile(join(projectRoot, DICTADO_FALSO), options.dictado, { mode: 0o755 })
  }
  const config = { ...options.config, ...(options.chatPropio && { chatPropio: true }) }
  if (Object.keys(config).length > 0) {
    await mkdir(join(projectRoot, '.fi'), { recursive: true })
    await writeFile(join(projectRoot, '.fi/config.json'), JSON.stringify(config))
  }
  return temporaryRoot
}

async function arrancar(temporaryRoot: string, daemonEntry: string): Promise<EstacionE2E> {
  const projectRoot = join(temporaryRoot, 'project')
  const userData = join(temporaryRoot, 'user-data')
  const conDictado = await access(join(projectRoot, DICTADO_FALSO)).then(
    () => true,
    () => false,
  )
  let electronApp: ElectronApplication | undefined
  let closed = false
  const close = async (): Promise<number | null> => {
    if (closed) return null
    closed = true
    const electronProcess = electronApp?.process()
    let closeError: unknown
    try {
      if (electronApp && electronProcess?.exitCode === null) {
        // La app conserva el proceso al cerrar su última ventana en macOS. Se
        // espera primero el evento `closed` (que desmonta bridge, supervisor y
        // cliente) y solo después se termina el host E2E con código cero.
        await within(
          electronApp.evaluate(async ({ BrowserWindow }) => {
            await Promise.all(
              BrowserWindow.getAllWindows().map(
                (window) =>
                  new Promise<void>((resolveClosed) => {
                    if (window.isDestroyed()) return resolveClosed()
                    window.once('closed', resolveClosed)
                    window.close()
                  }),
              ),
            )
          }),
          VENTANAS_TIMEOUT_MS,
          'el desmontaje de las ventanas Electron',
        )
        const didClose = electronApp.waitForEvent('close', { timeout: ELECTRON_EXIT_TIMEOUT_MS })
        await electronApp.evaluate(({ app }) => {
          setImmediate(() => app.exit(0))
        })
        await didClose
      }
    } catch (error) {
      closeError = error
      if (electronProcess?.exitCode === null) {
        electronProcess.kill('SIGTERM')
        await new Promise((resolveDelay) => setTimeout(resolveDelay, 500))
        if (electronProcess.exitCode === null) electronProcess.kill('SIGKILL')
      }
    } finally {
      await stopDaemon(userData)
      // Un zsh que aún está saliendo puede escribir en su carpeta mientras se borra.
      await rm(temporaryRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    }
    if (closeError) throw closeError
    return electronProcess?.exitCode ?? null
  }

  const reabrir = async (entretanto?: () => Promise<void>): Promise<EstacionE2E> => {
    const didClose = electronApp!.waitForEvent('close', { timeout: ELECTRON_EXIT_TIMEOUT_MS })
    await electronApp!.evaluate(({ app }) => {
      setImmediate(() => app.quit())
    })
    await didClose
    // Aquí y no antes: si no llegó a salir, `close` tiene que recogerla con su daemon.
    closed = true
    await entretanto?.()
    return await arrancar(temporaryRoot, daemonEntry)
  }

  try {
    electronApp = await _electron.launch({
      cwd: REPOSITORY_ROOT,
      ...(EJECUTABLE === undefined ? {} : { executablePath: EJECUTABLE }),
      args: [...SIN_MOLESTAR, `--user-data-dir=${userData}`, MAIN_ENTRY],
      env: {
        ...environmentFor(projectRoot),
        ESTACION_DAEMON_ENTRY: daemonEntry,
        ...(conDictado && { FI_DICTADO_AUXILIAR: join(projectRoot, DICTADO_FALSO) }),
      },
      timeout: 30_000,
    })
    const page = await electronApp.firstWindow({ timeout: 30_000 })
    const rendererDiagnostics: string[] = []
    page.on('pageerror', (error) => {
      rendererDiagnostics.push(error.stack ?? error.message)
    })
    page.on('console', (message) => {
      if (message.type() === 'error') rendererDiagnostics.push(`console: ${message.text()}`)
    })
    page.setDefaultTimeout(15_000)
    // BrowserWindow existe antes de que `ensureDaemon()` termine, por lo que
    // Playwright puede observar primero su documento about:blank. Esperar el
    // El protocolo privilegiado productivo evita que una aserción caiga
    // durante about:blank y, a la vez, prueba que no regresamos a file://.
    await page.waitForURL((url) => url.protocol === 'estacion:', {
      timeout: 30_000,
      waitUntil: 'domcontentloaded',
    })
    await page.locator('#root').waitFor({ state: 'attached' })
    try {
      await page.locator('#root > *').first().waitFor({ state: 'attached', timeout: 30_000 })
    } catch (error) {
      const details = rendererDiagnostics.length > 0 ? `\n${rendererDiagnostics.join('\n')}` : ''
      throw new Error(`el renderer no montó la aplicación${details}`, { cause: error })
    }
    return {
      electronApp,
      page,
      projectRoot,
      crashDaemon: () => crashAndWaitForReplacement(userData),
      close,
      reiniciar: () => reabrir(() => stopDaemon(userData)),
      reabrir,
    }
  } catch (error) {
    let daemonDiagnostic = ''
    try {
      daemonDiagnostic = await readFile(join(userData, 'e2e-daemon-error.log'), 'utf8')
    } catch (readError) {
      if ((readError as NodeJS.ErrnoException).code !== 'ENOENT') throw readError
    }
    await close()
    if (daemonDiagnostic) {
      throw new Error(`el daemon E2E no arrancó:\n${daemonDiagnostic.trim()}`, { cause: error })
    }
    throw error
  }
}
