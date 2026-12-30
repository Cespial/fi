import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { crearHandlerRenderer } from '../src/main/renderer-protocol.js'

describe('protocolo interno del renderer', () => {
  let temporal = ''
  let raiz = ''
  let fetchArchivo: ReturnType<typeof vi.fn<(url: string) => Promise<Response>>>

  beforeEach(async () => {
    temporal = await mkdtemp(join(tmpdir(), 'estacion-renderer-protocol-'))
    raiz = join(temporal, 'renderer')
    await mkdir(join(raiz, 'assets'), { recursive: true })
    await writeFile(join(raiz, 'index.html'), '<script src="./assets/app.js"></script>')
    await writeFile(join(raiz, 'assets/app.js'), 'console.log("ok")')
    await writeFile(join(temporal, 'secreto.txt'), 'privado')
    fetchArchivo = vi.fn(async (url: string) => new Response(`contenido:${fileURLToPath(url)}`))
  })

  afterEach(async () => {
    await rm(temporal, { recursive: true, force: true })
  })

  it('sirve la entrada y assets relativos únicamente desde la raíz fijada', async () => {
    const handler = crearHandlerRenderer(raiz, fetchArchivo)

    const entrada = await handler(new Request('estacion://app/'))
    expect(entrada.status).toBe(200)
    expect(await entrada.text()).toContain(join(raiz, 'index.html'))
    expect(entrada.headers.get('content-type')).toBe('text/html; charset=utf-8')

    const asset = await handler(new Request('estacion://app/assets/app.js?v=1'))
    expect(asset.status).toBe(200)
    expect(await asset.text()).toContain(join(raiz, 'assets/app.js'))
    expect(asset.headers.get('content-type')).toBe('text/javascript; charset=utf-8')
    expect(asset.headers.get('x-content-type-options')).toBe('nosniff')
    expect(fetchArchivo).toHaveBeenCalledTimes(2)
  })

  it('implementa HEAD sin devolver el cuerpo y rechaza métodos mutadores', async () => {
    const handler = crearHandlerRenderer(raiz, fetchArchivo)

    const head = await handler(new Request('estacion://app/assets/app.js', { method: 'HEAD' }))
    expect(head.status).toBe(200)
    expect(await head.text()).toBe('')
    expect(fetchArchivo).toHaveBeenCalledOnce()

    const post = await handler(new Request('estacion://app/', { method: 'POST' }))
    expect(post.status).toBe(405)
    expect(post.headers.get('allow')).toBe('GET, HEAD')
    expect(fetchArchivo).toHaveBeenCalledOnce()
  })

  it.each([
    'https://app/index.html',
    'estacion://otro/index.html',
    'estacion://app@otro/index.html',
    'estacion://app:443/index.html',
  ])('rechaza origen o autoridad ajenos: %s', async (url) => {
    // Electron entrega un Request, pero el constructor WHATWG no permite crear
    // credenciales para un test adversarial. El handler solo consume estas dos
    // propiedades del contrato.
    const request = { method: 'GET', url } as Request
    const response = await crearHandlerRenderer(raiz, fetchArchivo)(request)
    expect(response.status).toBe(403)
    expect(fetchArchivo).not.toHaveBeenCalled()
  })

  it.each([
    'estacion://app/%',
    'estacion://app/%00.txt',
    'estacion://app/%5c..%5csecreto.txt',
    'estacion://app/assets%2f..%2fsecreto.txt',
    'estacion://app//index.html',
  ])('rechaza codificación o separadores ambiguos: %s', async (url) => {
    const response = await crearHandlerRenderer(raiz, fetchArchivo)(new Request(url))
    expect(response.status).toBe(400)
    expect(fetchArchivo).not.toHaveBeenCalled()
  })

  it('no sirve traversal ni enlaces simbólicos aunque apunten a un archivo existente', async () => {
    const handler = crearHandlerRenderer(raiz, fetchArchivo)
    const alias = join(raiz, 'assets/alias.txt')
    await mkdir(dirname(alias), { recursive: true })
    await symlink(join(temporal, 'secreto.txt'), alias)

    const traversalLiteral = await handler({ method: 'GET', url: 'estacion://app/../secreto.txt' } as Request)
    const traversalCodificado = await handler({
      method: 'GET',
      url: 'estacion://app/%2e%2e/secreto.txt',
    } as Request)
    const enlace = await handler(new Request('estacion://app/assets/alias.txt'))

    expect(traversalLiteral.status).toBe(403)
    expect(traversalCodificado.status).toBe(403)
    expect(enlace.status).toBe(403)
    expect(fetchArchivo).not.toHaveBeenCalled()
  })

  it('no intenta servir directorios como archivos', async () => {
    const response = await crearHandlerRenderer(raiz, fetchArchivo)(new Request('estacion://app/assets'))
    expect(response.status).toBe(404)
    expect(fetchArchivo).not.toHaveBeenCalled()
  })

  it('responde 404 sin revelar rutas y 500 si la raíz configurada es inválida', async () => {
    const handler = crearHandlerRenderer(raiz, fetchArchivo)
    const ausente = await handler(new Request('estacion://app/assets/ausente.js'))
    expect(ausente.status).toBe(404)
    expect(await ausente.text()).not.toContain(raiz)

    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const raizInvalida = crearHandlerRenderer(join(temporal, 'no-existe'), fetchArchivo)
    const fallo = await raizInvalida(new Request('estacion://app/'))
    expect(fallo.status).toBe(500)
    expect(error).toHaveBeenCalledOnce()
  })
})
