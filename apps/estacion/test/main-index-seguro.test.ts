import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { CONFIG_POR_DEFECTO } from '../src/shared/config-tipos.js'
import { MAX_TEXTO_TERMINAL } from '../src/shared/ipc-seguro.js'

type Listener = (...args: unknown[]) => unknown

const electron = vi.hoisted(() => {
  const appListeners = new Map<string, Set<Listener>>()
  const ipcListeners = new Map<string, Set<Listener>>()
  const ipcHandlers = new Map<string, Listener>()
  const windows: FakeBrowserWindow[] = []
  const builtMenus: Array<{ template: unknown[]; popup: ReturnType<typeof vi.fn> }> = []
  const protocolHandlers = new Map<string, (request: Request) => Promise<Response>>()
  let nextRendererId = 1

  function addListener(target: Map<string, Set<Listener>>, name: string, listener: Listener): void {
    const listeners = target.get(name) ?? new Set<Listener>()
    listeners.add(listener)
    target.set(name, listeners)
  }

  class FakeSession {
    permissionCheck: Listener | undefined
    permissionRequest: Listener | undefined
    headersReceived: Listener | undefined
    setPermissionCheckHandler = vi.fn((handler: Listener) => {
      this.permissionCheck = handler
    })
    setPermissionRequestHandler = vi.fn((handler: Listener) => {
      this.permissionRequest = handler
    })
    webRequest = {
      onHeadersReceived: vi.fn((handler: Listener) => {
        this.headersReceived = handler
      }),
    }
  }

  class FakeWebContents {
    readonly id = nextRendererId++
    readonly mainFrame = {}
    readonly session = new FakeSession()
    readonly listeners = new Map<string, Set<Listener>>()
    destroyed = false
    send = vi.fn()
    isDestroyed = vi.fn(() => this.destroyed)
    setWindowOpenHandler = vi.fn((handler: Listener) => {
      addListener(this.listeners, 'window-open-handler', handler)
    })
    on = vi.fn((name: string, listener: Listener) => addListener(this.listeners, name, listener))
    once = vi.fn((name: string, listener: Listener) => addListener(this.listeners, name, listener))

    emit(name: string, ...args: unknown[]): void {
      for (const listener of this.listeners.get(name) ?? []) listener(...args)
    }
  }

  class FakeBrowserWindow {
    static getAllWindows = vi.fn(() => windows)
    static getFocusedWindow = vi.fn(() => windows[0] ?? null)

    readonly webContents = new FakeWebContents()
    readonly listeners = new Map<string, Set<Listener>>()
    readonly options: unknown
    destroyed = false
    focused = true
    minimized = false
    isDestroyed = vi.fn(() => this.destroyed)
    isFocused = vi.fn(() => this.focused)
    isMinimized = vi.fn(() => this.minimized)
    restore = vi.fn(() => {
      this.minimized = false
    })
    show = vi.fn()
    focus = vi.fn()
    loadURL = vi.fn(async () => undefined)
    loadFile = vi.fn(async () => undefined)
    on = vi.fn((name: string, listener: Listener) => addListener(this.listeners, name, listener))

    constructor(options: unknown) {
      this.options = options
      windows.push(this)
    }

    emit(name: string, ...args: unknown[]): void {
      for (const listener of this.listeners.get(name) ?? []) listener(...args)
    }
  }

  const app = {
    isPackaged: false,
    requestSingleInstanceLock: vi.fn(() => true),
    quit: vi.fn(),
    whenReady: vi.fn(async () => undefined),
    getPath: vi.fn((nombre: string) => `/tmp/${nombre}`),
    commandLine: { hasSwitch: vi.fn(() => false) },
    dock: { setIcon: vi.fn() },
    setPath: vi.fn(),
    setName: vi.fn(),
    focus: vi.fn(),
    on: vi.fn((name: string, listener: Listener) => addListener(appListeners, name, listener)),
  }
  const ipcMain = {
    on: vi.fn((name: string, listener: Listener) => addListener(ipcListeners, name, listener)),
    removeListener: vi.fn((name: string, listener: Listener) => ipcListeners.get(name)?.delete(listener)),
    handle: vi.fn((name: string, listener: Listener) => ipcHandlers.set(name, listener)),
  }
  const clipboard = { readText: vi.fn(() => 'portapapeles'), writeText: vi.fn() }
  const dialog = {
    showErrorBox: vi.fn(),
    showMessageBox: vi.fn(async (..._opciones: unknown[]) => ({ response: 1 })),
  }
  const Menu = {
    buildFromTemplate: vi.fn((template: unknown[]) => {
      const popup = vi.fn()
      builtMenus.push({ template, popup })
      return { popup }
    }),
    setApplicationMenu: vi.fn(),
  }
  const nativeTheme = { themeSource: 'system' }
  const net = { fetch: vi.fn(async () => new Response('archivo')) }
  const powerMonitor = { on: vi.fn() }
  const protocol = {
    registerSchemesAsPrivileged: vi.fn(),
    handle: vi.fn((scheme: string, handler: (request: Request) => Promise<Response>) => {
      protocolHandlers.set(scheme, handler)
    }),
    unhandle: vi.fn((scheme: string) => protocolHandlers.delete(scheme)),
  }
  const shell = { openExternal: vi.fn(async () => undefined) }

  return {
    app,
    appListeners,
    ipcMain,
    ipcListeners,
    ipcHandlers,
    clipboard,
    dialog,
    Menu,
    nativeTheme,
    net,
    powerMonitor,
    protocol,
    protocolHandlers,
    shell,
    BrowserWindow: FakeBrowserWindow,
    FakeWebContents,
    windows,
    builtMenus,
    resetIds: () => {
      nextRendererId = 1
    },
  }
})

const dependencies = vi.hoisted(() => {
  const clients: FakeDaemonClient[] = []
  const bridgeCleanup = vi.fn()
  const configCleanup = vi.fn()
  const supervisor = { recuperado: vi.fn(), caido: vi.fn(), dispose: vi.fn() }
  const connect = vi.fn<() => Promise<void>>(async () => undefined)
  let configListener: Listener | undefined

  class FakeDaemonClient {
    readonly path: string
    readonly statusListeners: Array<(status: 'connected' | 'disconnected') => void> = []
    statusListener = (status: 'connected' | 'disconnected') => {
      for (const listener of this.statusListeners) listener(status)
    }
    connect = connect
    onStatus = vi.fn((listener: (status: 'connected' | 'disconnected') => void) => {
      this.statusListeners.push(listener)
      return vi.fn()
    })
    onAttention = vi.fn(() => vi.fn())
    onRoutines = vi.fn(() => vi.fn())
    onSessions = vi.fn(() => vi.fn())
    list = vi.fn()
    close = vi.fn()

    constructor(path: string) {
      this.path = path
      clients.push(this)
    }
  }

  const ensureDaemon = vi.fn(async () => '/tmp/estacion.sock')
  const prepararDaemon = vi.fn(async () => '/tmp/estacion.sock')
  const actualizacionPendiente = vi.fn(async () => true)
  const terminarActualizacion = vi.fn(async () => undefined)
  const connectBridge = vi.fn(() => bridgeCleanup)
  const leerConfig = vi.fn(async () => ({
    ...CONFIG_POR_DEFECTO,
    fontSize: 11,
    fontFamily: 'Menlo',
    copiarAlSeleccionar: false,
  }))
  const rutaConfig = vi.fn(() => '/tmp/config.json')
  const vigilarConfig = vi.fn((_path: string, listener: Listener) => {
    configListener = listener
    return configCleanup
  })
  const crearSupervisor = vi.fn(() => supervisor)

  return {
    clients,
    FakeDaemonClient,
    connect,
    ensureDaemon,
    prepararDaemon,
    actualizacionPendiente,
    terminarActualizacion,
    connectBridge,
    bridgeCleanup,
    leerConfig,
    rutaConfig,
    vigilarConfig,
    configCleanup,
    configListener: () => configListener,
    clearConfigListener: () => {
      configListener = undefined
    },
    crearSupervisor,
    supervisor,
  }
})

const migracion = vi.hoisted(() => ({
  prepararDatosDeUsuario: vi.fn(async (appData: string) => `${appData}/fi`),
  migrarConfig: vi.fn(async () => undefined),
}))

const otraFiAbierta = vi.hoisted(() => vi.fn<() => Promise<string | null>>(async () => null))

const dictado = vi.hoisted(() => ({
  dictadoDisponible: vi.fn(() => true),
  conectarDictado: vi.fn((_esSuya: unknown, _config: unknown, _enviar: (evento: unknown) => void) => vi.fn()),
}))

vi.mock('electron', () => ({
  app: electron.app,
  BrowserWindow: electron.BrowserWindow,
  clipboard: electron.clipboard,
  dialog: electron.dialog,
  ipcMain: electron.ipcMain,
  Menu: electron.Menu,
  nativeTheme: electron.nativeTheme,
  net: electron.net,
  powerMonitor: electron.powerMonitor,
  protocol: electron.protocol,
  shell: electron.shell,
}))

vi.mock('@estacion/client', () => ({ DaemonClient: dependencies.FakeDaemonClient }))
vi.mock('../src/main/bridge.js', () => ({ connectBridge: dependencies.connectBridge }))
vi.mock('../src/main/daemon-launcher.js', () => ({
  actualizacionPendiente: dependencies.actualizacionPendiente,
  ensureDaemon: dependencies.ensureDaemon,
  prepararDaemon: dependencies.prepararDaemon,
  terminarActualizacion: dependencies.terminarActualizacion,
}))
vi.mock('../src/main/config.js', () => ({
  CONFIG_POR_DEFECTO,
  leerConfig: dependencies.leerConfig,
  rutaConfig: dependencies.rutaConfig,
  vigilarConfig: dependencies.vigilarConfig,
}))
vi.mock('../src/main/migracion-fi.js', () => migracion)
vi.mock('../src/main/otra-fi.js', async (original) => ({ ...(await original<object>()), otraFiAbierta }))
vi.mock('../src/main/conectar-dictado.js', () => dictado)
vi.mock('../src/main/conectar-conversaciones.js', () => ({ conectarConversaciones: () => vi.fn() }))
vi.mock('../src/main/supervisor.js', () => ({ crearSupervisor: dependencies.crearSupervisor }))

function emit(target: Map<string, Set<Listener>>, name: string, ...args: unknown[]): void {
  for (const listener of target.get(name) ?? []) listener(...args)
}

function invoke(name: string, ...args: unknown[]): unknown {
  const handler = electron.ipcHandlers.get(name)
  if (handler === undefined) throw new Error(`invoke no registrado: ${name}`)
  return handler(...args)
}

async function boot(
  options: { packaged?: boolean; rendererUrl?: string } = {},
): Promise<InstanceType<typeof electron.BrowserWindow>> {
  electron.app.isPackaged = options.packaged ?? false
  if (options.rendererUrl === undefined) delete process.env.ELECTRON_RENDERER_URL
  else process.env.ELECTRON_RENDERER_URL = options.rendererUrl
  await import('../src/main/index.js')
  await vi.waitFor(() => expect(dependencies.clients).toHaveLength(1))
  const window = electron.windows[0]
  if (window === undefined) throw new Error('la ventana no fue creada')
  await vi.waitFor(() => expect(window.loadFile.mock.calls.length + window.loadURL.mock.calls.length).toBe(1))
  return window
}

describe('entrypoint Electron endurecido', () => {
  beforeEach(() => {
    vi.resetModules()
    vi.clearAllMocks()
    electron.appListeners.clear()
    electron.ipcListeners.clear()
    electron.ipcHandlers.clear()
    electron.windows.length = 0
    electron.builtMenus.length = 0
    electron.protocolHandlers.clear()
    electron.resetIds()
    electron.app.isPackaged = false
    electron.app.requestSingleInstanceLock.mockReturnValue(true)
    electron.app.whenReady.mockResolvedValue(undefined)
    electron.clipboard.readText.mockReturnValue('portapapeles')
    electron.shell.openExternal.mockResolvedValue(undefined)
    dependencies.clients.length = 0
    dependencies.connect.mockResolvedValue(undefined)
    dependencies.prepararDaemon.mockResolvedValue('/tmp/estacion.sock')
    dependencies.clearConfigListener()
    delete process.env.ELECTRON_RENDERER_URL
  })

  afterEach(() => {
    delete process.env.ELECTRON_RENDERER_URL
    vi.restoreAllMocks()
  })

  it('blinda navegación, permisos, CSP e IPC privilegiado del renderer', async () => {
    const window = await boot({ rendererUrl: 'http://localhost:5173' })
    expect(window.options).toMatchObject({ width: 1200, height: 800, minWidth: 680, minHeight: 480 })
    // Opaca: sin vibrancy y con el fondo del tema.
    expect(window.options).toMatchObject({ backgroundColor: '#000000', trafficLightPosition: { x: 14, y: 11 } })
    expect(window.options).not.toHaveProperty('vibrancy')
    expect(electron.app.setName).toHaveBeenCalledWith('fi')
    expect(electron.app.dock.setIcon).toHaveBeenCalledWith(expect.stringMatching(/build\/icono\/fi-dock\.png$/))
    expect(JSON.stringify(electron.builtMenus[0]?.template)).toContain('toggleDevTools')
    const contents = window.webContents
    const session = contents.session
    expect(electron.nativeTheme.themeSource).toBe('dark')
    expect(electron.protocol.registerSchemesAsPrivileged).toHaveBeenCalledWith([
      {
        scheme: 'estacion',
        privileges: { standard: true, secure: true, supportFetchAPI: true },
      },
    ])
    expect(electron.protocol.handle).toHaveBeenCalledWith('estacion', expect.any(Function))
    expect(window.loadURL).toHaveBeenCalledWith('http://localhost:5173/')

    expect(session.permissionCheck?.()).toBe(false)
    let permiso = true
    session.permissionRequest?.({}, 'camera', (allowed: unknown) => {
      permiso = allowed === true
    })
    expect(permiso).toBe(false)
    expect(contents.listeners.get('window-open-handler')?.values().next().value?.()).toEqual({ action: 'deny' })
    for (const eventName of ['will-navigate', 'will-redirect', 'will-attach-webview']) {
      const event = { preventDefault: vi.fn() }
      contents.emit(eventName, event)
      expect(event.preventDefault).toHaveBeenCalledOnce()
    }

    let subresourceHeaders: unknown
    session.headersReceived?.(
      { resourceType: 'script', responseHeaders: { Existing: ['yes'] } },
      (headers: unknown) => {
        subresourceHeaders = headers
      },
    )
    expect(subresourceHeaders).toEqual({ responseHeaders: { Existing: ['yes'] } })
    let mainHeaders: { responseHeaders?: Record<string, string[]> } = {}
    session.headersReceived?.(
      {
        resourceType: 'mainFrame',
        responseHeaders: { 'content-security-policy': ['unsafe'], Existing: ['yes'] },
      },
      (headers: unknown) => {
        mainHeaders = headers as { responseHeaders?: Record<string, string[]> }
      },
    )
    expect(mainHeaders.responseHeaders?.['content-security-policy']).toBeUndefined()
    expect(mainHeaders.responseHeaders?.['Content-Security-Policy']?.[0]).toContain("default-src 'none'")
    expect(mainHeaders.responseHeaders?.['Content-Security-Policy']?.[0]).toContain('ws://localhost:5173')

    const trustedEvent = { sender: contents, senderFrame: contents.mainFrame }
    expect(invoke('estacion:portapapeles-leer', trustedEvent)).toBe('portapapeles')
    invoke('estacion:portapapeles-escribir', trustedEvent, 'nuevo')
    expect(electron.clipboard.writeText).toHaveBeenCalledWith('nuevo')
    expect(() => invoke('estacion:portapapeles-escribir', trustedEvent, '😀'.repeat(MAX_TEXTO_TERMINAL))).toThrow(
      /inválido/,
    )

    const destroyed = new electron.FakeWebContents()
    destroyed.destroyed = true
    Object.defineProperty(destroyed, 'mainFrame', {
      get() {
        throw new TypeError('Object has been destroyed')
      },
    })
    expect(() => invoke('estacion:portapapeles-leer', { sender: destroyed, senderFrame: {} })).toThrow(/no autorizado/)

    expect(invoke('estacion:dictado-disponible', trustedEvent)).toBe(true)
    expect(() => invoke('estacion:dictado-disponible', { sender: destroyed, senderFrame: {} })).toThrow(/no autorizado/)
    // El renderer sigue sin permisos: el micrófono es del proceso principal.
    session.permissionRequest?.({}, 'media', (allowed: unknown) => expect(allowed).toBe(false))
    const enviarDictado = dictado.conectarDictado.mock.calls[0]![2]
    enviarDictado({ id: 1, t: 'escuchando' })
    expect(contents.send).toHaveBeenCalledWith('estacion:dictado', { id: 1, t: 'escuchando' })

    await expect(invoke('estacion:actualizacion-pendiente', trustedEvent)).resolves.toBe(true)
    await expect(invoke('estacion:actualizacion-terminar', trustedEvent)).resolves.toEqual({ ok: true })
    dependencies.terminarActualizacion.mockRejectedValueOnce(new Error('no terminó a tiempo'))
    await expect(invoke('estacion:actualizacion-terminar', trustedEvent)).resolves.toEqual({
      ok: false,
      error: { message: 'no terminó a tiempo', code: null, retryable: true },
    })
    const ajeno = { sender: new electron.FakeWebContents(), senderFrame: {} }
    dependencies.terminarActualizacion.mockClear()
    expect(() => invoke('estacion:actualizacion-pendiente', ajeno)).toThrow(/no autorizado/)
    await expect(invoke('estacion:actualizacion-terminar', ajeno)).rejects.toThrow(/no autorizado/)
    expect(dependencies.terminarActualizacion).not.toHaveBeenCalled()
  })

  it('filtra URL y desmonta recursos aunque cierre la ventana', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const window = await boot({ packaged: true, rendererUrl: 'https://attacker.example/app' })
    expect(JSON.stringify(electron.builtMenus[0]?.template)).not.toContain('toggleDevTools')
    const contents = window.webContents
    const event = { sender: contents, senderFrame: contents.mainFrame }
    expect(window.loadFile).not.toHaveBeenCalled()
    expect(window.loadURL).toHaveBeenCalledWith('estacion://app/')

    emit(electron.ipcListeners, 'estacion:abrir-url', event, 'javascript:alert(1)')
    emit(electron.ipcListeners, 'estacion:abrir-url', event, ' HTTPS://EXAMPLE.COM/a ')
    expect(electron.shell.openExternal).toHaveBeenCalledOnce()
    expect(electron.shell.openExternal).toHaveBeenCalledWith('https://example.com/a')
    electron.shell.openExternal.mockRejectedValueOnce(new Error('sin navegador'))
    emit(electron.ipcListeners, 'estacion:abrir-url', event, 'https://example.com/falla')
    await vi.waitFor(() =>
      expect(error).toHaveBeenCalledWith('no se pudo abrir la URL en el navegador:', expect.any(Error)),
    )

    emit(electron.ipcListeners, 'estacion:menu-contextual', event, true)
    const contextual = electron.builtMenus.at(-1)
    expect(contextual?.popup).toHaveBeenCalledWith({ window })
    const contextualItems = contextual?.template as Array<{ click?: () => void }>
    contextualItems[0]?.click?.()
    expect(contents.send).toHaveBeenCalledWith('estacion:menu', 'copiar')
    window.destroyed = true
    expect(() => contextualItems[1]?.click?.()).not.toThrow()
    window.destroyed = false

    emit(electron.ipcListeners, 'estacion:menu-fila', event, 'a1b2c3d4e5f60718')
    const rowMenu = electron.builtMenus.at(-1)?.template as Array<{ click?: () => void }>
    rowMenu[0]?.click?.()
    expect(contents.send).toHaveBeenCalledWith('estacion:menu', 'terminal-renombrar:a1b2c3d4e5f60718')

    emit(electron.ipcListeners, 'estacion:config-pedir', event)
    await vi.waitFor(() =>
      expect(contents.send).toHaveBeenCalledWith('estacion:config', {
        ...CONFIG_POR_DEFECTO,
        fontSize: 11,
        fontFamily: 'Menlo',
        copiarAlSeleccionar: false,
      }),
    )
    dependencies.configListener()?.({
      ...CONFIG_POR_DEFECTO,
      fontSize: 18,
      fontFamily: 'Monaco',
      copiarAlSeleccionar: true,
    })
    expect(contents.send).toHaveBeenCalledWith('estacion:config', {
      ...CONFIG_POR_DEFECTO,
      fontSize: 18,
      fontFamily: 'Monaco',
      copiarAlSeleccionar: true,
    })

    const client = dependencies.clients[0]
    if (client === undefined) throw new Error('cliente ausente')
    client.statusListener('connected')
    expect(dependencies.supervisor.recuperado).toHaveBeenCalledOnce()
    expect(client.list).toHaveBeenCalledOnce()
    client.statusListener('disconnected')
    expect(dependencies.supervisor.caido).toHaveBeenCalledOnce()

    window.minimized = true
    emit(electron.appListeners, 'second-instance')
    expect(window.restore).toHaveBeenCalledOnce()
    expect(window.show).toHaveBeenCalledOnce()
    expect(window.focus).toHaveBeenCalledOnce()

    window.emit('closed')
    expect(dependencies.bridgeCleanup).toHaveBeenCalledOnce()
    expect(dependencies.configCleanup).toHaveBeenCalledOnce()
    expect(dependencies.supervisor.dispose).toHaveBeenCalledOnce()
    expect(client.close).toHaveBeenCalledOnce()
    for (const channel of [
      'estacion:abrir-url',
      'estacion:menu-contextual',
      'estacion:menu-fila',
      'estacion:config-pedir',
    ]) {
      expect(electron.ipcListeners.get(channel)?.size ?? 0).toBe(0)
    }
  })

  it('migra datos y configuración antes del bloqueo de instancia y de leer la configuración', async () => {
    await boot({ packaged: true })
    expect(electron.app.setPath).toHaveBeenCalledExactlyOnceWith('userData', '/tmp/appData/fi')
    const orden = [
      migracion.prepararDatosDeUsuario,
      electron.app.setPath,
      migracion.migrarConfig,
      electron.app.requestSingleInstanceLock,
      dependencies.leerConfig,
    ].map((fn) => fn.mock.invocationCallOrder[0]!)
    expect(orden).toEqual([...orden].sort((a, b) => a - b))
    // El icono del Dock ya viene en el bundle.
    expect(electron.app.dock.setIcon).not.toHaveBeenCalled()
  })

  it('respeta --user-data-dir: no toca la carpeta de datos habitual', async () => {
    electron.app.commandLine.hasSwitch.mockReturnValueOnce(true)
    await boot()
    expect(electron.app.commandLine.hasSwitch).toHaveBeenCalledWith('user-data-dir')
    expect(migracion.prepararDatosDeUsuario).not.toHaveBeenCalled()
    expect(electron.app.setPath).not.toHaveBeenCalled()
  })

  it('el menú se instala una vez y el tema sigue a la configuración, también en vivo', async () => {
    type Item = { label?: string; accelerator?: string; click?: () => void; submenu?: Item[] }
    const window = await boot({ packaged: true })
    const items = () =>
      (electron.builtMenus.at(-1)?.template as Item[]).flatMap(({ submenu = [] }) => submenu).filter((i) => i.label)
    const atajo = (label: string) => items().find((item) => item.label === label)?.accelerator
    expect(
      ['Nueva terminal', 'Abrir agente…', 'Limpiar pantalla', 'Terminar proceso', 'Paleta de comandos…'].map(atajo),
    ).toEqual(['CmdOrCtrl+T', 'CmdOrCtrl+J', 'CmdOrCtrl+L', 'CmdOrCtrl+W', 'CmdOrCtrl+K'])
    const atajos = items().flatMap(({ accelerator }) => accelerator ?? [])
    expect(new Set(atajos).size).toBe(atajos.length)
    items()
      .find(({ label }) => label === 'Paleta de comandos…')
      ?.click?.()
    expect(window.webContents.send).toHaveBeenCalledWith('estacion:menu', 'paleta')

    const construidos = electron.builtMenus.length
    dependencies.configListener()?.({ ...CONFIG_POR_DEFECTO, tema: 'claro' })
    expect(electron.nativeTheme.themeSource).toBe('light')
    expect(electron.builtMenus).toHaveLength(construidos)

    dependencies.configListener()?.(CONFIG_POR_DEFECTO)
    expect(electron.nativeTheme.themeSource).toBe('dark')
  })

  it('los atajos de paneles y atención mandan su acción', async () => {
    const window = await boot()
    type Item = { label?: string; accelerator?: string; click?: () => void; submenu?: Item[] }
    const items = (lista: Item[]): Item[] => lista.flatMap((item) => [item, ...items(item.submenu ?? [])])
    const todos = items(electron.builtMenus[0]!.template as Item[])
    const pulsar = (atajo: string) => {
      const item = todos.find(({ accelerator }) => accelerator === atajo)
      item!.click!()
      return window.webContents.send.mock.lastCall
    }
    for (const [atajo, accion] of [
      ['CmdOrCtrl+P', 'proyectos'],
      ['CmdOrCtrl+D', 'dividir-derecha'],
      ['Shift+CmdOrCtrl+D', 'dividir-abajo'],
      ['Alt+CmdOrCtrl+W', 'cerrar-panel'],
      ['Alt+CmdOrCtrl+Left', 'foco-izquierda'],
      ['Control+Command+Down', 'panel-crecer-abajo'],
      ['CmdOrCtrl+U', 'mesa'],
      ['Control+Tab', 'terminal-anterior'],
      ['Shift+CmdOrCtrl+Return', 'ampliar-panel'],
      ['CmdOrCtrl+Up', 'comando-anterior'],
      ['CmdOrCtrl+Down', 'comando-siguiente'],
      ['Shift+CmdOrCtrl+C', 'copiar-salida'],
      ['Alt+CmdOrCtrl+R', 'repetir-al-lado'],
    ]) {
      expect(pulsar(atajo!)).toEqual(['estacion:menu', accion])
    }
    // Sin atajo, pero alcanzables por teclado desde el menú.
    for (const [label, accion] of [
      ['Renombrar terminal', 'terminal-renombrar'],
      ['Duplicar terminal', 'terminal-duplicar'],
    ]) {
      todos.find((item) => item.label === label)!.click!()
      expect(window.webContents.send.mock.lastCall).toEqual(['estacion:menu', accion])
    }
    const atajos = todos.flatMap(({ accelerator }) => accelerator ?? [])
    expect(new Set(atajos).size).toBe(atajos.length)
  })

  it('al salir o al apagarse el Mac pide congelar lo guardado', async () => {
    const window = await boot()
    const congelar = ['estacion:menu', 'congelar-espacio']
    emit(electron.appListeners, 'before-quit')
    expect(window.webContents.send.mock.lastCall).toEqual(congelar)
    window.webContents.send.mockClear()
    const [evento, alApagar] = electron.powerMonitor.on.mock.calls[0] as unknown as [string, () => void]
    expect(evento).toBe('shutdown')
    alApagar()
    expect(window.webContents.send).toHaveBeenCalledExactlyOnceWith(...congelar)
  })

  it('activar la app mientras lee la configuración no abre una segunda ventana', async () => {
    let entregar!: (config: typeof CONFIG_POR_DEFECTO) => void
    dependencies.leerConfig.mockImplementationOnce(() => new Promise((resolve) => (entregar = resolve)))
    await import('../src/main/index.js')
    await vi.waitFor(() => expect(dependencies.leerConfig).toHaveBeenCalledOnce())
    emit(electron.appListeners, 'activate')
    expect(electron.windows).toHaveLength(0)
    entregar({ ...CONFIG_POR_DEFECTO, tema: 'claro' })
    await vi.waitFor(() => expect(dependencies.clients).toHaveLength(1))
    expect(electron.windows).toHaveLength(1)
    expect(electron.windows[0]?.options).toMatchObject({ backgroundColor: '#ffffff' })
  })

  it('cancela el arranque si la ventana cierra durante connect sin tocar el BrowserWindow destruido', async () => {
    let resolverConnect: (() => void) | undefined
    const connectDiferido = new Promise<void>((resolve) => {
      resolverConnect = resolve
    })
    dependencies.connect.mockImplementationOnce(() => connectDiferido)

    await import('../src/main/index.js')
    await vi.waitFor(() => expect(dependencies.connect).toHaveBeenCalledOnce())
    const window = electron.windows[0]
    const client = dependencies.clients[0]
    if (window === undefined || client === undefined) throw new Error('arranque incompleto')
    const contents = window.webContents

    window.destroyed = true
    contents.destroyed = true
    window.emit('closed')
    Object.defineProperty(window, 'webContents', {
      configurable: true,
      get() {
        throw new TypeError('Object has been destroyed')
      },
    })

    expect(client.close).toHaveBeenCalledOnce()
    expect(dependencies.supervisor.dispose).toHaveBeenCalledOnce()
    resolverConnect?.()
    await connectDiferido
    await new Promise((resolve) => setTimeout(resolve, 0))

    expect(dependencies.connectBridge).not.toHaveBeenCalled()
    expect(window.loadURL).not.toHaveBeenCalled()
    expect(window.loadFile).not.toHaveBeenCalled()
    expect(electron.dialog.showErrorBox).not.toHaveBeenCalled()
    expect(electron.app.quit).not.toHaveBeenCalled()

    window.emit('closed')
    expect(client.close).toHaveBeenCalledOnce()
    expect(dependencies.supervisor.dispose).toHaveBeenCalledOnce()
  })

  it('no crea una ventana secundaria y termina si no obtiene el lock', async () => {
    electron.app.requestSingleInstanceLock.mockReturnValueOnce(false)
    await import('../src/main/index.js')
    await vi.waitFor(() => expect(electron.app.quit).toHaveBeenCalledOnce())
    expect(electron.windows).toHaveLength(0)
    expect(dependencies.prepararDaemon).not.toHaveBeenCalled()
    expect(electron.dialog.showErrorBox).not.toHaveBeenCalled()
  })

  it('si la que está abierta es otra copia, dice cuál y qué hacer antes de salir', async () => {
    electron.app.requestSingleInstanceLock.mockReturnValueOnce(false)
    otraFiAbierta.mockResolvedValueOnce('/x/anterior/fi-1034.app')
    electron.app.whenReady.mockReturnValue(new Promise(() => undefined))
    await import('../src/main/index.js')
    await vi.waitFor(() => expect(electron.app.quit).toHaveBeenCalledOnce())
    expect(electron.dialog.showErrorBox).toHaveBeenCalledExactlyOnceWith(
      'Ya hay otra fi abierta',
      expect.stringMatching(/«fi-1034» \(\/x\/anterior\/fi-1034\.app\)\. Ciérrala con ⌘Q.*vuelve a abrir esta\./),
    )
    expect(electron.windows).toHaveLength(0)
  })

  it('un daemon lento no cierra fi: lo dice y reintenta con el mismo cliente', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    dependencies.connect.mockRejectedValueOnce(Object.assign(new Error('initialize'), { code: 'REQUEST_TIMEOUT' }))
    electron.dialog.showMessageBox.mockResolvedValueOnce({ response: 0 })
    const window = await boot()
    expect(electron.dialog.showMessageBox).toHaveBeenCalledExactlyOnceWith(
      window,
      expect.objectContaining({
        message: 'fi tarda en responder',
        detail: 'Tus terminales siguen abiertas. Espera un momento y reintenta.',
        buttons: ['Reintentar', 'Salir'],
      }),
    )
    expect(dependencies.connect).toHaveBeenCalledTimes(2)
    expect(dependencies.clients).toHaveLength(1)
    expect(electron.app.quit).not.toHaveBeenCalled()
  })

  it('muestra un error no sensible y termina si falla el arranque', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    dependencies.prepararDaemon.mockRejectedValueOnce(new Error('daemon inválido'))
    await import('../src/main/index.js')
    await vi.waitFor(() => expect(electron.app.quit).toHaveBeenCalledOnce())
    expect(electron.dialog.showMessageBox).toHaveBeenCalledExactlyOnceWith(
      electron.windows[0],
      expect.objectContaining({ message: 'fi no pudo arrancar', detail: 'daemon inválido' }),
    )
    expect(error).toHaveBeenCalled()
  })
})
