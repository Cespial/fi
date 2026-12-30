import { lstat, realpath } from 'node:fs/promises'
import { extname, isAbsolute, join, relative, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

export const ESQUEMA_RENDERER = 'estacion'
export const HOST_RENDERER = 'app'
export const URL_RENDERER = `${ESQUEMA_RENDERER}://${HOST_RENDERER}/`

type FetchArchivo = (url: string) => Promise<Response>

const MIME_POR_EXTENSION: Readonly<Record<string, string>> = {
  '.css': 'text/css; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
  '.ico': 'image/x-icon',
  '.jpeg': 'image/jpeg',
  '.jpg': 'image/jpeg',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.txt': 'text/plain; charset=utf-8',
  '.wasm': 'application/wasm',
  '.webp': 'image/webp',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
}

class SolicitudRendererInvalida extends Error {
  constructor(readonly status: 400 | 403 | 404) {
    super(`solicitud renderer inválida (${status})`)
  }
}

function respuestaError(status: 400 | 403 | 404 | 405 | 500): Response {
  const mensajes = {
    400: 'Solicitud inválida',
    403: 'Recurso no permitido',
    404: 'Recurso no encontrado',
    405: 'Método no permitido',
    500: 'No se pudo cargar el recurso',
  } as const
  const headers = new Headers({
    'Cache-Control': 'no-store',
    'Content-Type': 'text/plain; charset=utf-8',
    'X-Content-Type-Options': 'nosniff',
  })
  if (status === 405) headers.set('Allow', 'GET, HEAD')
  return new Response(mensajes[status], { status, headers })
}

function segmentosSolicitados(urlCruda: string): string[] {
  const prefijo = `${ESQUEMA_RENDERER}://`
  if (!urlCruda.startsWith(prefijo)) throw new SolicitudRendererInvalida(403)

  const resto = urlCruda.slice(prefijo.length)
  const finAutoridad = resto.search(/[/?#]/u)
  const autoridad = finAutoridad === -1 ? resto : resto.slice(0, finAutoridad)
  if (autoridad !== HOST_RENDERER) throw new SolicitudRendererInvalida(403)

  const sufijo = finAutoridad === -1 ? '' : resto.slice(finAutoridad)
  const finRuta = sufijo.search(/[?#]/u)
  const rutaCodificada = (finRuta === -1 ? sufijo : sufijo.slice(0, finRuta)) || '/'
  // Un separador codificado crea interpretaciones distintas entre URL, path y
  // el backend `file:`. Se rechaza antes de decodificar para que solo exista
  // una representación de cada ruta.
  if (/%(?:2f|5c)/iu.test(rutaCodificada)) throw new SolicitudRendererInvalida(400)

  let ruta: string
  try {
    ruta = decodeURIComponent(rutaCodificada)
  } catch {
    throw new SolicitudRendererInvalida(400)
  }
  if (!ruta.startsWith('/') || ruta.includes('\\') || ruta.includes('\0')) {
    throw new SolicitudRendererInvalida(400)
  }

  const segmentos = ruta.slice(1).split('/')
  if (segmentos.some((segmento) => segmento === '.' || segmento === '..')) {
    throw new SolicitudRendererInvalida(403)
  }
  if (segmentos.length > 1 && segmentos.some((segmento) => segmento.length === 0)) {
    throw new SolicitudRendererInvalida(400)
  }
  if (segmentos.length === 1 && segmentos[0] === '') return ['index.html']
  return segmentos
}

function estaDentroDe(raiz: string, candidato: string): boolean {
  const desdeRaiz = relative(raiz, candidato)
  return desdeRaiz === '' || (!desdeRaiz.startsWith('..') && !isAbsolute(desdeRaiz))
}

async function resolverArchivo(raizReal: string, segmentos: readonly string[]): Promise<string> {
  const candidato = resolve(raizReal, ...segmentos)
  if (!estaDentroDe(raizReal, candidato)) throw new SolicitudRendererInvalida(403)

  // `realpath` impide escapes por symlink, pero además rechazamos cualquier
  // symlink dentro del árbol: así el conjunto servido coincide exactamente con
  // los archivos físicos incluidos bajo `out/renderer` en el ASAR.
  let actual = raizReal
  let metadataFinal
  for (const segmento of segmentos) {
    actual = join(actual, segmento)
    try {
      metadataFinal = await lstat(actual)
    } catch {
      throw new SolicitudRendererInvalida(404)
    }
    if (metadataFinal.isSymbolicLink()) throw new SolicitudRendererInvalida(403)
  }
  if (metadataFinal === undefined || !metadataFinal.isFile()) throw new SolicitudRendererInvalida(404)

  let archivoReal: string
  try {
    archivoReal = await realpath(candidato)
  } catch {
    throw new SolicitudRendererInvalida(404)
  }
  if (!estaDentroDe(raizReal, archivoReal)) throw new SolicitudRendererInvalida(403)
  return archivoReal
}

/** Crea un handler cerrado sobre la única raíz que puede exponer el renderer. */
export function crearHandlerRenderer(raizRenderer: string, fetchArchivo: FetchArchivo) {
  let raizReal: Promise<string> | undefined
  const obtenerRaizReal = (): Promise<string> => {
    raizReal ??= (async () => {
      const metadata = await lstat(raizRenderer)
      if (metadata.isSymbolicLink()) throw new Error('la raíz del renderer no puede ser un enlace simbólico')
      return realpath(raizRenderer)
    })()
    return raizReal
  }

  return async (request: Request): Promise<Response> => {
    const metodo = request.method.toUpperCase()
    if (metodo !== 'GET' && metodo !== 'HEAD') return respuestaError(405)

    try {
      const segmentos = segmentosSolicitados(request.url)
      const archivo = await resolverArchivo(await obtenerRaizReal(), segmentos)
      const response = await fetchArchivo(pathToFileURL(archivo).href)
      const headers = new Headers(response.headers)
      headers.set('X-Content-Type-Options', 'nosniff')
      // `net.fetch(file:)` no garantiza el MIME correcto en todas las
      // plataformas. Para extensiones conocidas, la allowlist local manda.
      const mime = MIME_POR_EXTENSION[extname(archivo).toLowerCase()]
      if (mime !== undefined) headers.set('Content-Type', mime)
      else if (!headers.has('Content-Type')) headers.set('Content-Type', 'application/octet-stream')
      return new Response(metodo === 'HEAD' ? null : response.body, {
        status: response.status,
        statusText: response.statusText,
        headers,
      })
    } catch (error) {
      if (error instanceof SolicitudRendererInvalida) return respuestaError(error.status)
      console.error('no se pudo servir un recurso interno del renderer:', error)
      return respuestaError(500)
    }
  }
}
