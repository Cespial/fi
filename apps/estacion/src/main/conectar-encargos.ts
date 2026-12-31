import { readFile, rename, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { app, ipcMain, utilityProcess, type IpcMainEvent, type IpcMainInvokeEvent } from 'electron'
import { expandirCarpeta } from '../shared/config-tipos.js'
import { esEstadoEncargos, type EstadoEncargos } from '../shared/encargos.js'
import { validarIpcDesdeRenderer } from '../shared/ipc-seguro.js'
import { copiarEncargo } from './encargos/copiar.js'
import type { Mirada, Peticion } from './encargos/mirar.js'

const CADA_MS = 60_000
/** Entre dos miradas: lo que no cambia en este tiempo ya llegó entero. */
const REPOSO_MS = 2_500
/** Seguidas, mientras algo sigue llegando; después, a la siguiente de cada minuto. */
const MAX_SEGUIDAS = 12
const PLAZO_MS = 15_000
/** Traerlo de Drive lo pidió el usuario. */
const PLAZO_DESCARGA_MS = 60_000
const MAX_VISTOS = 1_000

export interface EnMarcha {
  /** `null`: no contestó. */
  mirada: Promise<Mirada | null>
  matar: () => void
}

/** Un proceso y no un hilo: una lectura de Drive que no vuelve no se puede cancelar, y a un hilo no se le puede matar. */
function lanzarProceso(peticion: Peticion): EnMarcha {
  const proceso = utilityProcess.fork(join(import.meta.dirname, 'encargos.js'), [], {
    serviceName: 'fi encargos',
    stdio: 'ignore',
  })
  const mirada = new Promise<Mirada | null>((resolver) => {
    proceso.once('message', (valor: Mirada) => {
      resolver(valor)
      proceso.kill()
    })
    proceso.once('exit', () => resolver(null))
    proceso.postMessage(peticion)
  })
  return { mirada, matar: () => void proceso.kill() }
}

async function leerVistos(ruta: string): Promise<string[]> {
  try {
    const crudo: unknown = JSON.parse(await readFile(ruta, 'utf8'))
    return Array.isArray(crudo) ? crudo.filter((uno) => typeof uno === 'string').slice(-MAX_VISTOS) : []
  } catch {
    return []
  }
}

/**
 * Los encargos que otras apps dejan en la carpeta de `config.json`. Se mira al
 * pedirlo la ventana y cada minuto; lo visto se apunta en los datos de fi,
 * nunca en la carpeta. Devuelve cómo soltarlo.
 */
export function conectarEncargos(
  esDeLaVentana: (evento: IpcMainEvent | IpcMainInvokeEvent) => boolean,
  carpeta: () => string | null,
  enviar: (estado: EstadoEncargos) => void,
  lanzar: (peticion: Peticion) => EnMarcha = lanzarProceso,
): () => void {
  const archivo = join(app.getPath('userData'), 'encargos-vistos.json')
  let vistos: Promise<string[]> | undefined
  let guardando = Promise.resolve()
  let raiz: string | null = null
  let ultimo: EstadoEncargos = { problema: null, encargos: [] }
  let anteriores: Record<string, string> = {}
  let miradaEn = -Infinity
  let seguidas = 0
  let enMarcha: EnMarcha | null = null
  let otraVez = false
  let porForzar: string | null = null
  let pronto: ReturnType<typeof setTimeout> | undefined
  let soltado = false

  const publicar = (estado: EstadoEncargos) => {
    ultimo = estado
    enviar(estado)
  }
  const programar = (ms: number) => {
    clearTimeout(pronto)
    pronto = setTimeout(() => void mirar(), ms)
  }

  const mirar = async (): Promise<void> => {
    if (soltado) return
    const pedida = carpeta()
    const deAhora = pedida === null ? null : expandirCarpeta(pedida, homedir())
    if (deAhora !== raiz) {
      raiz = deAhora
      anteriores = {}
      miradaEn = -Infinity
      enMarcha?.matar()
      publicar({ problema: null, encargos: [] })
    }
    if (raiz === null) return
    if (enMarcha !== null) {
      otraVez = true
      return
    }
    // Dos miradas seguidas no dirían si algo está quieto.
    const falta = miradaEn + REPOSO_MS - Date.now()
    if (falta > 0 && porForzar === null) return programar(falta)
    const forzar = porForzar
    const suya = raiz
    porForzar = null
    otraVez = false
    miradaEn = Date.now()
    // Antes de cualquier espera: otra petición tiene que ver que ya hay una.
    let matar = () => {}
    const esta: EnMarcha = { mirada: Promise.resolve(null), matar: () => matar() }
    enMarcha = esta
    let vencida = false
    vistos ??= leerVistos(archivo)
    const deVistos = await vistos
    let mirada: Mirada | null = null
    if (!soltado && raiz === suya) {
      const lanzada = lanzar({ raiz: suya, anteriores, vistos: deVistos, forzar })
      matar = lanzada.matar
      const plazo = setTimeout(
        () => {
          vencida = true
          lanzada.matar()
        },
        forzar === null ? PLAZO_MS : PLAZO_DESCARGA_MS,
      )
      mirada = await lanzada.mirada.catch(() => null)
      clearTimeout(plazo)
    }
    if (enMarcha === esta) enMarcha = null
    if (soltado) return
    if (raiz !== suya) return void mirar()
    if (mirada === null || !esEstadoEncargos(mirada)) {
      // El que no llegó de Drive no se lleva por delante a los demás.
      if (forzar === null) publicar({ problema: vencida ? 'plazo' : 'carpeta', encargos: [] })
      else enviar({ ...ultimo, problema: 'plazo' })
    } else {
      anteriores = mirada.firmas
      seguidas = mirada.llegando ? seguidas + 1 : 0
      const recientes = new Set(await vistos)
      if (soltado) return
      // Alguno pudo darse por visto mientras se miraba.
      const encargos = mirada.encargos.filter(({ id, firma }) => !recientes.has(`${id} ${firma}`))
      publicar({ problema: mirada.problema, encargos })
      if (mirada.llegando && seguidas < MAX_SEGUIDAS) programar(REPOSO_MS)
    }
    if (otraVez || porForzar !== null) void mirar()
  }

  const alMirar = (evento: IpcMainEvent, ...args: unknown[]) => {
    if (!esDeLaVentana(evento) || !validarIpcDesdeRenderer('estacion:encargos-mirar', args)) return
    porForzar = (args[0] as string | null) ?? porForzar
    // Una ventana recién cargada no sabe nada: lo último, mientras se mira.
    enviar(ultimo)
    void mirar()
  }
  const alVer = (evento: IpcMainEvent, ...args: unknown[]) => {
    if (!esDeLaVentana(evento) || !validarIpcDesdeRenderer('estacion:encargo-visto', args)) return
    const [id, firma] = args as [string, string]
    const previos = vistos ?? leerVistos(archivo)
    vistos = previos.then((lista) => [...new Set([...lista, `${id} ${firma}`])].slice(-MAX_VISTOS))
    const ahora = vistos
    guardando = guardando
      .then(async () => {
        await writeFile(`${archivo}.tmp`, JSON.stringify(await ahora), { mode: 0o600 })
        await rename(`${archivo}.tmp`, archivo)
      })
      .catch((error: unknown) => console.error('no se pudo guardar qué encargos se han visto:', error))
    publicar({ ...ultimo, encargos: ultimo.encargos.filter((uno) => uno.id !== id || uno.firma !== firma) })
  }
  /** De lo que hay en memoria, que es lo que se enseñó: el archivo no se vuelve a leer. `null`: ya no es ese. */
  const alCopiar = async (evento: IpcMainInvokeEvent, ...args: unknown[]): Promise<string | null> => {
    if (!esDeLaVentana(evento) || !validarIpcDesdeRenderer('estacion:encargo-copiar', args)) {
      throw new Error('mensaje IPC inválido')
    }
    const [id, huella] = args
    const este = ultimo.encargos.find((uno) => uno.id === id && uno.huella === huella && uno.estado === 'listo')
    return este === undefined ? null : await copiarEncargo(este)
  }
  ipcMain.handle('estacion:encargo-copiar', alCopiar)
  ipcMain.on('estacion:encargos-mirar', alMirar)
  ipcMain.on('estacion:encargo-visto', alVer)
  const cada = setInterval(() => {
    seguidas = 0
    void mirar()
  }, CADA_MS)
  return () => {
    soltado = true
    clearInterval(cada)
    clearTimeout(pronto)
    enMarcha?.matar()
    ipcMain.removeHandler('estacion:encargo-copiar')
    ipcMain.removeListener('estacion:encargos-mirar', alMirar)
    ipcMain.removeListener('estacion:encargo-visto', alVer)
  }
}
