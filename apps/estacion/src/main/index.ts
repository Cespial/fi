import { homedir } from 'node:os'
import { join } from 'node:path'
import {
  app,
  BrowserWindow,
  clipboard,
  dialog,
  ipcMain,
  Menu,
  nativeTheme,
  net,
  powerMonitor,
  protocol,
  shell,
  type IpcMainEvent,
  type IpcMainInvokeEvent,
  type MenuItemConstructorOptions,
  type Session,
  type WebContents,
} from 'electron'
import { DaemonClient } from '@estacion/client'
import { connectBridge } from './bridge.js'
import { conectarAvisosDeRutinas } from './avisos-rutinas.js'
import { conectarAvisos } from './conectar-avisos.js'
import { conectarConversaciones } from './conectar-conversaciones.js'
import { conectarDictado, dictadoDisponible } from './conectar-dictado.js'
import { conectarEncargos } from './conectar-encargos.js'
import { conectarProyectos } from './conectar-proyectos.js'
import { CONFIG_POR_DEFECTO, leerConfig, rutaConfig, vigilarConfig, type Config } from './config.js'
import { actualizacionPendiente, ensureDaemon, prepararDaemon, terminarActualizacion } from './daemon-launcher.js'
import { nombreDeApp, otraFiAbierta } from './otra-fi.js'
import { registrarEnvioAGrok } from './enviar-a-grok.js'
import { migrarConfig, prepararDatosDeUsuario } from './migracion-fi.js'
import { plantillaContextual, plantillaContextualTerminal } from './menu-contextual.js'
import { crearSupervisor } from './supervisor.js'
import { crearHandlerRenderer, ESQUEMA_RENDERER, URL_RENDERER } from './renderer-protocol.js'
import { validarIpcDesdeRenderer, validarIpcHaciaRenderer } from '../shared/ipc-seguro.js'
import {
  normalizarUrlExterna,
  normalizarUrlRendererDesarrollo,
  politicaSeguridadContenido,
} from '../shared/url-segura.js'

/** Con el Mac muy cargado el daemon vive, pero tarda en contestar. */
const SALUDO_DEL_DAEMON_MS = 10_000

const sesionesConCsp = new WeakSet<Session>()
const contenidosBlindados = new WeakSet<WebContents>()
const renderersConfiables = new Set<number>()
let portapapelesRegistrado = false
let actualizacionRegistrada = false
let dictadoRegistrado = false
let configActual: Config = CONFIG_POR_DEFECTO
// El nombre sale en el menú de la app y en el Dock también sin empaquetar.
// Antes de `ready`.
app.setName('fi')
// Debe registrarse antes de `ready`; de lo contrario Chromium no trata el
// origen como estándar y los assets relativos del renderer dejan de resolver.
protocol.registerSchemesAsPrivileged([
  {
    scheme: ESQUEMA_RENDERER,
    privileges: { standard: true, secure: true, supportFetchAPI: true },
  },
])

// Electron no emite `ready` hasta que este módulo termina de evaluarse. La
// carpeta de datos se decide antes del bloqueo de instancia, que vive en ella.
if (!app.commandLine.hasSwitch('user-data-dir')) {
  app.setPath('userData', await prepararDatosDeUsuario(app.getPath('appData')))
}
await migrarConfig(homedir())
const instanciaPrincipal = app.requestSingleInstanceLock()

function esFramePrincipal(evento: IpcMainEvent | IpcMainInvokeEvent, window: BrowserWindow): boolean {
  if (window.isDestroyed()) return false
  const renderer = window.webContents
  return !renderer.isDestroyed() && evento.sender === renderer && evento.senderFrame === renderer.mainFrame
}

function esRendererConfiable(evento: IpcMainInvokeEvent): boolean {
  // `mainFrame` deja de ser una lectura segura una vez destruido el
  // WebContents. Los invokes pueden llegar ya encolados durante el cierre, así
  // que hay que cortar antes de tocar cualquier propiedad que Electron pueda
  // invalidar.
  return (
    !evento.sender.isDestroyed() &&
    renderersConfiables.has(evento.sender.id) &&
    evento.senderFrame === evento.sender.mainFrame
  )
}

function enviarAWindow(window: BrowserWindow, canal: string, ...args: unknown[]): void {
  if (!validarIpcHaciaRenderer(canal, args)) {
    console.warn(`se descartó un mensaje main → renderer inválido para ${canal}`)
    return
  }
  if (!window.isDestroyed() && !window.webContents.isDestroyed()) {
    window.webContents.send(canal, ...args)
  }
}

/** El renderer no recibe permisos Chromium; el portapapeles cruza un IPC mínimo. */
function registrarPortapapeles(): void {
  if (portapapelesRegistrado) return
  portapapelesRegistrado = true

  ipcMain.handle('estacion:portapapeles-leer', (evento) => {
    if (!esRendererConfiable(evento) || !validarIpcDesdeRenderer('estacion:portapapeles-leer', [])) {
      throw new Error('remitente IPC no autorizado')
    }
    const texto = clipboard.readText()
    if (!validarIpcDesdeRenderer('estacion:portapapeles-escribir', [texto])) {
      throw new Error('el contenido del portapapeles excede el límite permitido')
    }
    return texto
  })

  ipcMain.handle('estacion:portapapeles-escribir', (evento, ...args: unknown[]) => {
    if (!esRendererConfiable(evento) || !validarIpcDesdeRenderer('estacion:portapapeles-escribir', args)) {
      throw new Error('mensaje IPC inválido')
    }
    clipboard.writeText(args[0] as string)
  })
}

/** El daemon sobrevive a la app: tras una actualización puede seguir vivo el de antes. */
function registrarActualizacion(): void {
  if (actualizacionRegistrada) return
  actualizacionRegistrada = true
  ipcMain.handle('estacion:actualizacion-pendiente', (evento, ...args: unknown[]) => {
    if (!esRendererConfiable(evento) || !validarIpcDesdeRenderer('estacion:actualizacion-pendiente', args)) {
      throw new Error('remitente IPC no autorizado')
    }
    return actualizacionPendiente()
  })
  ipcMain.handle('estacion:actualizacion-terminar', async (evento, ...args: unknown[]) => {
    if (!esRendererConfiable(evento) || !validarIpcDesdeRenderer('estacion:actualizacion-terminar', args)) {
      throw new Error('remitente IPC no autorizado')
    }
    try {
      await terminarActualizacion()
      return { ok: true }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      return { ok: false, error: { message, code: null, retryable: true } }
    }
  })
}

function registrarDictado(): void {
  if (dictadoRegistrado) return
  dictadoRegistrado = true
  ipcMain.handle('estacion:dictado-disponible', (evento, ...args: unknown[]) => {
    if (!esRendererConfiable(evento) || !validarIpcDesdeRenderer('estacion:dictado-disponible', args)) {
      throw new Error('remitente IPC no autorizado')
    }
    return dictadoDisponible()
  })
}

function configurarSesionSegura(sesion: Session, cspHttp: string | null): void {
  // El portapapeles y las URL externas pasan por APIs main explícitas. No hay
  // razón para conceder cámara, geolocalización, MIDI, clipboard-read, etc.
  sesion.setPermissionCheckHandler(() => false)
  sesion.setPermissionRequestHandler((_webContents, _permiso, responder) => responder(false))

  // La build de producción inyecta su meta CSP en index.html; este header
  // existe exclusivamente para el dev server.
  if (cspHttp === null || sesionesConCsp.has(sesion)) return
  sesionesConCsp.add(sesion)
  sesion.webRequest.onHeadersReceived((detalles, responder) => {
    if (detalles.resourceType !== 'mainFrame') {
      responder({ responseHeaders: detalles.responseHeaders })
      return
    }
    const cabeceras = { ...detalles.responseHeaders }
    for (const nombre of Object.keys(cabeceras)) {
      if (nombre.toLowerCase() === 'content-security-policy') delete cabeceras[nombre]
    }
    cabeceras['Content-Security-Policy'] = [cspHttp]
    responder({ responseHeaders: cabeceras })
  })
}

function blindarNavegacion(contenido: WebContents): void {
  if (contenidosBlindados.has(contenido)) return
  contenidosBlindados.add(contenido)
  contenido.setWindowOpenHandler(() => ({ action: 'deny' }))
  contenido.on('will-navigate', (evento) => evento.preventDefault())
  contenido.on('will-redirect', (evento) => evento.preventDefault())
  contenido.on('will-attach-webview', (evento) => evento.preventDefault())
}

// La política es global: una ventana futura no adquiere navegación remota por
// olvidar copiar la configuración defensiva de la ventana principal.
app.on('web-contents-created', (_evento, contenido) => blindarNavegacion(contenido))

/** `false`: el usuario prefiere salir. */
async function quiereReintentar(window: BrowserWindow, error: unknown): Promise<boolean> {
  const lento = (error as { code?: unknown } | null)?.code === 'REQUEST_TIMEOUT'
  const { response } = await dialog.showMessageBox(window, {
    type: 'warning',
    message: lento ? 'fi tarda en responder' : 'fi no pudo arrancar',
    detail: lento
      ? 'Tus terminales siguen abiertas. Espera un momento y reintenta.'
      : error instanceof Error
        ? error.message
        : 'Ocurrió un error de arranque.',
    buttons: ['Reintentar', 'Salir'],
    defaultId: 0,
    cancelId: 1,
  })
  return response === 0
}

async function createWindow(): Promise<void> {
  const entradaRenderer = process.env.ELECTRON_RENDERER_URL
  const urlDesarrollo = normalizarUrlRendererDesarrollo(entradaRenderer, app.isPackaged)
  if (entradaRenderer && urlDesarrollo === null) {
    console.warn('se ignoró ELECTRON_RENDERER_URL: solo se permite loopback durante desarrollo')
  }

  const window = new BrowserWindow({
    width: 1200,
    height: 800,
    // El modo compacto se hace cargo del reflow/zoom, pero por debajo de esta
    // caja ni un diálogo ni el terminal conservan un target de
    // interacción razonable. El usuario aún puede usar 200–400% de zoom: ese
    // zoom reduce el viewport CSS y activa el overlay de sidebar.
    minWidth: 680,
    minHeight: 480,
    // Sin esto macOS cascadea cada ventana nueva desde la posición de la
    // anterior, y tras unos cuantos arranques la ventana aparece fuera de la
    // pantalla: la app está viva, con su renderer, y no se ve. Centrarla la
    // ata siempre a la pantalla principal.
    center: true,
    titleBarStyle: 'hiddenInset',
    // Centra los semáforos en los 36 px de la cabecera.
    trafficLightPosition: { x: 14, y: 11 },
    // El `--fondo` de cada tema: la ventana se ve antes de que cargue el CSS.
    backgroundColor: configActual.tema === 'claro' ? '#ffffff' : '#000000',
    webPreferences: {
      // Los preload sandboxed no admiten imports ESM. electron-vite lo bundlea
      // como un único CommonJS para que el wrapper limitado de Electron solo
      // necesite `require('electron')` y no exponga Node al renderer.
      preload: join(import.meta.dirname, '../preload/index.cjs'),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      webSecurity: true,
      allowRunningInsecureContent: false,
      // La ventana de fondo sigue drenando la salida: sin esto, el rAF se
      // congela y el buffer de escritura de xterm crece hasta lanzar.
      backgroundThrottling: false,
    },
  })

  let cerrada = false
  let desmontada = false
  let clientePropio: DaemonClient | undefined
  let supervisorPropio: ReturnType<typeof crearSupervisor> | undefined
  const desmontajes: Array<() => void> = []
  const registrarDesmontaje = (desmontar: () => void): void => {
    if (desmontada) {
      desmontar()
      return
    }
    desmontajes.push(desmontar)
  }
  const desmontar = (): void => {
    if (desmontada) return
    desmontada = true
    for (const liberar of desmontajes.splice(0).reverse()) {
      try {
        liberar()
      } catch (error) {
        console.error('no se pudo liberar un recurso de la ventana:', error)
      }
    }
  }
  // La ventana adquiere estos recursos progresivamente. Registrar su
  // ownership antes del primer await cubre tanto el cierre durante
  // `prepararDaemon` como durante el handshake del cliente.
  registrarDesmontaje(() => clientePropio?.close())
  registrarDesmontaje(() => supervisorPropio?.dispose())
  window.on('closed', () => {
    cerrada = true
    desmontar()
  })
  const arranqueCancelado = (): boolean => cerrada || window.isDestroyed()

  const rendererId = window.webContents.id
  renderersConfiables.add(rendererId)
  registrarDesmontaje(() => renderersConfiables.delete(rendererId))
  window.webContents.once('destroyed', () => renderersConfiables.delete(rendererId))
  configurarSesionSegura(
    window.webContents.session,
    urlDesarrollo === null ? null : politicaSeguridadContenido(urlDesarrollo),
  )

  // Ningún contenido de la terminal puede crear una BrowserWindow, navegar la
  // privilegiada ni adjuntar un webview. Los enlaces aceptados salen por el
  // canal explícito `estacion:abrir-url` y siempre terminan en el navegador.
  blindarNavegacion(window.webContents)

  const crearCliente = (path: string): DaemonClient => {
    const client = new DaemonClient(path, undefined, { handshakeTimeoutMs: SALUDO_DEL_DAEMON_MS })
    clientePropio = client

    // Si el PROCESO del demonio muere, el cliente reintenta conectar pero no hay
    // socket al que volver: el supervisor es quien lo relanza.
    const supervisor = crearSupervisor({ relanzar: ensureDaemon })
    supervisorPropio = supervisor
    registrarDesmontaje(
      client.onStatus((status) => {
        if (status === 'connected') {
          supervisor.recuperado()
          client.list()
        } else {
          supervisor.caido()
        }
      }),
    )
    return client
  }

  /** `null`: se cerró la ventana, o el usuario eligió salir. */
  const conectar = async (): Promise<DaemonClient | null> => {
    for (;;) {
      try {
        const path = await prepararDaemon()
        if (arranqueCancelado()) return null
        const client = clientePropio ?? crearCliente(path)
        await client.connect()
        return arranqueCancelado() ? null : client
      } catch (error) {
        if (arranqueCancelado()) return null
        console.error('fi no pudo conectarse a sus terminales:', error)
        const reintentar = await quiereReintentar(window, error)
        if (arranqueCancelado()) return null
        if (!reintentar) {
          app.quit()
          return null
        }
      }
    }
  }

  const arrancar = async (): Promise<void> => {
    const client = await conectar()
    if (client === null) return
    const avisos = conectarAvisos(
      window,
      client,
      () => configActual,
      (id) => enviarAWindow(window, 'estacion:menu', `ir-terminal:${id}`),
    )
    registrarDesmontaje(avisos.desmontar)
    registrarDesmontaje(
      conectarAvisosDeRutinas(window, client, () => enviarAWindow(window, 'estacion:menu', 'abrir-mesa')),
    )
    registrarDesmontaje(connectBridge(window, client, avisos.alCambiarVisibles, avisos.alCambiarOrigenes))

    registrarDesmontaje(
      conectarDictado(
        (evento) => esFramePrincipal(evento, window),
        () => configActual,
        (evento) => enviarAWindow(window, 'estacion:dictado', evento),
      ),
    )

    registrarDesmontaje(
      conectarConversaciones(
        (evento) => esFramePrincipal(evento, window),
        (tanda) => enviarAWindow(window, 'estacion:conversaciones', tanda),
        () => configActual,
      ),
    )

    registrarDesmontaje(
      conectarEncargos(
        (evento) => esFramePrincipal(evento, window),
        () => configActual.encargos,
        (estado) => enviarAWindow(window, 'estacion:encargos', estado),
      ),
    )

    const desmontarUrl = (() => {
      const listener = (evento: Electron.IpcMainEvent, url: string) => {
        if (!esFramePrincipal(evento, window)) return
        if (!validarIpcDesdeRenderer('estacion:abrir-url', [url])) return
        // Se revalida aquí a propósito: este proceso es el que abre el navegador
        // y no puede fiarse de que el renderer haya filtrado.
        const normalizada = normalizarUrlExterna(url)
        if (normalizada === null) return
        // Sin este catch un fallo (p. ej. sin navegador por defecto) queda
        // invisible: el usuario hace clic y no pasa nada, sin rastro alguno.
        shell.openExternal(normalizada).catch((error: unknown) => {
          console.error('no se pudo abrir la URL en el navegador:', error)
        })
      }
      ipcMain.on('estacion:abrir-url', listener)
      return () => {
        ipcMain.removeListener('estacion:abrir-url', listener)
      }
    })()
    registrarDesmontaje(desmontarUrl)

    const desmontarContextual = (() => {
      const listener = (evento: Electron.IpcMainEvent, haySeleccion: boolean) => {
        // Mismo motivo que en el aviso: ipcMain es un singleton del proceso, así
        // que sin este filtro, con dos ventanas abiertas, un clic derecho en una
        // abriría también el menú de la otra.
        if (!esFramePrincipal(evento, window)) return
        if (!validarIpcDesdeRenderer('estacion:menu-contextual', [haySeleccion])) return
        Menu.buildFromTemplate(
          plantillaContextual(haySeleccion).map((item) => ({
            label: item.label,
            enabled: item.enabled,
            // El menú sobrevive al popup: entre el clic derecho y la elección del
            // usuario la ventana puede haberse cerrado, y mandar a un webContents
            // destruido lanza. Misma guarda que `enviarConfig` y que el puente.
            click: () => enviarAWindow(window, 'estacion:menu', item.accion),
          })),
        ).popup({ window })
      }
      ipcMain.on('estacion:menu-contextual', listener)
      return () => {
        ipcMain.removeListener('estacion:menu-contextual', listener)
      }
    })()
    registrarDesmontaje(desmontarContextual)

    const desmontarMenuFila = (() => {
      const listener = (evento: Electron.IpcMainEvent, id: string) => {
        if (!esFramePrincipal(evento, window)) return
        if (!validarIpcDesdeRenderer('estacion:menu-fila', [id])) return
        Menu.buildFromTemplate(
          plantillaContextualTerminal().map((item) => ({
            label: item.label,
            enabled: item.enabled,
            // Reusa el canal `estacion:menu` que ya escuchan varios componentes:
            // el prefijo `terminal-` y el `:id` es lo que le permite a Sidebar saber
            // de qué fila viene, sin abrir un canal de vuelta nuevo.
            click: () => {
              enviarAWindow(window, 'estacion:menu', `terminal-${item.accion}:${id}`)
            },
          })),
        ).popup({ window })
      }
      ipcMain.on('estacion:menu-fila', listener)
      return () => {
        ipcMain.removeListener('estacion:menu-fila', listener)
      }
    })()
    registrarDesmontaje(desmontarMenuFila)

    const enviarConfig = (config: Config) => {
      aplicarConfig(config)
      enviarAWindow(window, 'estacion:config', config)
    }
    // La primera configuración se manda cuando el renderer la PIDE, no cuando la
    // página termina de cargar: el renderer retrasa el montaje de React hasta que
    // resuelven las fuentes y su suscripción no existe hasta que corre el efecto,
    // así que nada ordenaba `did-finish-load` contra esa suscripción. Perder esa
    // carrera dejaba `~/.fi/config.json` sin aplicar al arrancar, en
    // silencio: parecía que la configuración no funcionaba. Los cambios del
    // archivo se siguen empujando (recarga viva) por `vigilarConfig`.
    const desmontarPedirConfig = (() => {
      const listener = (evento: Electron.IpcMainEvent) => {
        if (!esFramePrincipal(evento, window)) return
        if (!validarIpcDesdeRenderer('estacion:config-pedir', [])) return
        void leerConfig().then(enviarConfig)
      }
      ipcMain.on('estacion:config-pedir', listener)
      return () => {
        ipcMain.removeListener('estacion:config-pedir', listener)
      }
    })()
    registrarDesmontaje(desmontarPedirConfig)
    registrarDesmontaje(vigilarConfig(rutaConfig(), enviarConfig))
    registrarDesmontaje(conectarProyectos((evento) => esFramePrincipal(evento, window), enviarConfig))

    if (urlDesarrollo !== null) {
      await window.loadURL(urlDesarrollo)
    } else {
      await window.loadURL(URL_RENDERER)
    }
  }

  try {
    await arrancar()
  } catch (error) {
    const cancelado = arranqueCancelado()
    desmontar()
    if (!cancelado) throw error
  }
}

/** La que ya estaba pasa al frente; si es otra copia, el usuario creería que es esta. */
async function avisarDeOtraFi(): Promise<void> {
  const otra = await otraFiAbierta(app.getPath('userData'), process.execPath)
  if (otra === null) return
  app.focus({ steal: true })
  // Sin el bloqueo de instancia, `ready` no llega mientras no se salga: este diálogo es el que no lo necesita.
  dialog.showErrorBox(
    'Ya hay otra fi abierta',
    `Es «${nombreDeApp(otra)}» (${otra}). Ciérrala con ⌘Q, que tus terminales siguen vivas, y vuelve a abrir esta.`,
  )
}

if (!instanciaPrincipal) {
  avisarDeOtraFi()
    .catch((error) => console.error('no se pudo avisar de la otra fi:', error))
    .finally(() => app.quit())
} else {
  app.on('second-instance', () => {
    const window = BrowserWindow.getAllWindows()[0]
    if (window === undefined) return
    if (window.isMinimized()) window.restore()
    window.show()
    window.focus()
  })

  // Al apagar el Mac los shells mueren uno a uno: el renderer guarda antes lo que
  // había y no apunta esas bajas.
  const congelarEspacio = () => {
    for (const window of BrowserWindow.getAllWindows()) enviarAWindow(window, 'estacion:menu', 'congelar-espacio')
  }
  app.on('before-quit', congelarEspacio)

  let primeraVentanaPedida = false
  app
    .whenReady()
    .then(async () => {
      // Empaquetada, el Dock toma el icono del bundle.
      if (!app.isPackaged) app.dock?.setIcon(join(import.meta.dirname, '../../build/icono/fi-dock.png'))
      instalarMenu()
      // Antes de crear la ventana: su fondo depende de ella.
      aplicarConfig(await leerConfig())
      protocol.handle(
        ESQUEMA_RENDERER,
        crearHandlerRenderer(join(import.meta.dirname, '../renderer'), (url) => net.fetch(url)),
      )
      // Solo existe después de `ready`.
      powerMonitor.on('shutdown', congelarEspacio)
      registrarPortapapeles()
      registrarActualizacion()
      registrarDictado()
      registrarEnvioAGrok(esRendererConfiable)
      primeraVentanaPedida = true
      return createWindow()
    })
    .catch((error) => {
      console.error('no se pudo abrir la ventana:', error)
      dialog.showErrorBox(
        'fi no pudo arrancar',
        error instanceof Error ? error.message : 'Ocurrió un error de arranque no recuperable.',
      )
      // Sin ventana ni supervisor no existe un estado recuperable. Permanecer
      // invisible en el Dock confunde al usuario y deja recursos vivos.
      app.quit()
    })

  // Este oyente es obligatorio, no decorativo: sin ninguno registrado,
  // Electron cierra la app al cerrarse la última ventana —en cualquier
  // plataforma— y `activate` nunca llega a dispararse.
  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit()
  })

  app.on('activate', () => {
    // macOS también activa la app al abrirla, mientras aún se lee la configuración.
    if (primeraVentanaPedida && BrowserWindow.getAllWindows().length === 0) {
      createWindow().catch((error) => console.error('no se pudo reabrir la ventana:', error))
    }
  })
}

const DIRECCIONES = [
  { hacia: 'izquierda', lugar: 'de la izquierda', borde: 'la izquierda', tecla: 'Left' },
  { hacia: 'derecha', lugar: 'de la derecha', borde: 'la derecha', tecla: 'Right' },
  { hacia: 'arriba', lugar: 'de arriba', borde: 'arriba', tecla: 'Up' },
  { hacia: 'abajo', lugar: 'de abajo', borde: 'abajo', tecla: 'Down' },
]

function menuAccion(accion: string): void {
  const window = BrowserWindow.getFocusedWindow()
  if (window) enviarAWindow(window, 'estacion:menu', accion)
}

/** Lo que la configuración cambia fuera del renderer: el tema nativo. */
function aplicarConfig(config: Config): void {
  configActual = config
  // Los menús nativos siguen al tema de fi, esté como esté el sistema.
  nativeTheme.themeSource = config.tema === 'claro' ? 'light' : 'dark'
}

function instalarMenu(): void {
  const herramientasDesarrollo: MenuItemConstructorOptions[] = app.isPackaged
    ? []
    : [{ type: 'separator' }, { role: 'toggleDevTools' }]
  Menu.setApplicationMenu(
    Menu.buildFromTemplate([
      { role: 'appMenu' },
      {
        label: 'Shell',
        submenu: [
          { label: 'Nueva terminal', accelerator: 'CmdOrCtrl+T', click: () => menuAccion('nueva-terminal') },
          { label: 'Abrir agente…', accelerator: 'CmdOrCtrl+J', click: () => menuAccion('agentes') },
          { label: 'Proyectos…', accelerator: 'CmdOrCtrl+P', click: () => menuAccion('proyectos') },
          { type: 'separator' },
          { label: 'Dividir a la derecha', accelerator: 'CmdOrCtrl+D', click: () => menuAccion('dividir-derecha') },
          { label: 'Dividir abajo', accelerator: 'Shift+CmdOrCtrl+D', click: () => menuAccion('dividir-abajo') },
          { label: 'Repetir al lado', accelerator: 'Alt+CmdOrCtrl+R', click: () => menuAccion('repetir-al-lado') },
          { label: 'Cerrar panel', accelerator: 'Alt+CmdOrCtrl+W', click: () => menuAccion('cerrar-panel') },
          { type: 'separator' },
          { label: 'Renombrar terminal', click: () => menuAccion('terminal-renombrar') },
          { label: 'Duplicar terminal', click: () => menuAccion('terminal-duplicar') },
          { type: 'separator' },
          {
            label: 'Copiar la salida del último comando',
            accelerator: 'Shift+CmdOrCtrl+C',
            click: () => menuAccion('copiar-salida'),
          },
          { label: 'Limpiar pantalla', accelerator: 'CmdOrCtrl+L', click: () => menuAccion('limpiar') },
          { type: 'separator' },
          { label: 'Terminar proceso', accelerator: 'CmdOrCtrl+W', click: () => menuAccion('matar') },
          { label: 'Cerrar la ventana', accelerator: 'Shift+CmdOrCtrl+W', role: 'close' },
        ],
      },
      { role: 'editMenu' },
      {
        label: 'Vista',
        submenu: [
          { label: 'Paleta de comandos…', accelerator: 'CmdOrCtrl+K', click: () => menuAccion('paleta') },
          { type: 'separator' },
          { label: 'Aumentar fuente', accelerator: 'CmdOrCtrl+=', click: () => menuAccion('fuente-mas') },
          { label: 'Reducir fuente', accelerator: 'CmdOrCtrl+-', click: () => menuAccion('fuente-menos') },
          { label: 'Tamaño original', accelerator: 'CmdOrCtrl+0', click: () => menuAccion('fuente-normal') },
          { label: 'Buscar', accelerator: 'CmdOrCtrl+F', click: () => menuAccion('buscar') },
          { label: 'Ir al comando anterior', accelerator: 'CmdOrCtrl+Up', click: () => menuAccion('comando-anterior') },
          {
            label: 'Ir al comando siguiente',
            accelerator: 'CmdOrCtrl+Down',
            click: () => menuAccion('comando-siguiente'),
          },
          {
            label: 'Mostrar u ocultar barra lateral',
            accelerator: 'CmdOrCtrl+B',
            click: () => menuAccion('alternar-sidebar'),
          },
          ...herramientasDesarrollo,
        ],
      },
      {
        label: 'Ventana',
        submenu: [
          { role: 'minimize' },
          { role: 'zoom' },
          { type: 'separator' },
          {
            label: 'Mesa',
            accelerator: 'CmdOrCtrl+U',
            click: () => menuAccion('mesa'),
          },
          {
            label: 'Volver a la terminal anterior',
            accelerator: 'Control+Tab',
            click: () => menuAccion('terminal-anterior'),
          },
          {
            label: 'Paneles',
            submenu: [
              {
                label: 'Ampliar o restaurar',
                accelerator: 'Shift+CmdOrCtrl+Return',
                click: () => menuAccion('ampliar-panel'),
              },
              { type: 'separator' },
              ...DIRECCIONES.map(({ hacia, lugar, tecla }) => ({
                label: `Ir al panel ${lugar}`,
                accelerator: `Alt+CmdOrCtrl+${tecla}`,
                click: () => menuAccion(`foco-${hacia}`),
              })),
              { type: 'separator' },
              ...DIRECCIONES.map(({ hacia, borde, tecla }) => ({
                label: `Agrandar hacia ${borde}`,
                accelerator: `Control+Command+${tecla}`,
                click: () => menuAccion(`panel-crecer-${hacia}`),
              })),
            ],
          },
          { type: 'separator' },
          ...Array.from({ length: 9 }, (_, i) => ({
            label: `Terminal ${i + 1}`,
            accelerator: `CmdOrCtrl+${i + 1}`,
            click: () => menuAccion(`sesion-${i + 1}`),
          })),
        ],
      },
    ]),
  )
}
