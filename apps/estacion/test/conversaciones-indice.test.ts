import { appendFile, chmod, mkdir, mkdtemp, readFile, rm, stat, symlink, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { buscarConversaciones, type Hallazgo } from '../src/main/conversaciones/busqueda.js'
import { crearIndice } from '../src/main/conversaciones/indice.js'
import { enUnaLinea, palabrasDe, plegar, posicionDe, trozoDe } from '../src/main/conversaciones/texto.js'
import {
  escribirClaude,
  escribirCodex,
  idInventado,
  lineasDeClaude,
  type ClaudeInventada,
} from './helpers/conversaciones-inventadas.js'

const DIA = 86_400_000
const HOY = Date.UTC(2026, 5, 20)
let raiz: string
let claude: string
let codex: string
let archivo: string

beforeEach(async () => {
  raiz = await mkdtemp(join(tmpdir(), 'fi-conversaciones-'))
  claude = join(raiz, 'claude')
  codex = join(raiz, 'codex')
  archivo = join(raiz, 'conversaciones.json')
})
afterEach(() => rm(raiz, { recursive: true, force: true }))

const nuevo = () => crearIndice(archivo, { claude, codex, cuentas: raiz })
const una = (n: number, cambios: Partial<ClaudeInventada> = {}) =>
  escribirClaude(claude, {
    n,
    carpeta: '/casa/app',
    fecha: HOY - n * DIA,
    turnos: [{ usuario: `encargo ${n}`, agente: 'hecho' }],
    ...cambios,
  })
async function buscar(
  consulta: string,
  cambios: Partial<Parameters<typeof buscarConversaciones>[1]> = {},
  indice = nuevo(),
) {
  const halladas: Hallazgo[] = []
  const fin = await buscarConversaciones(indice, {
    consulta,
    carpeta: null,
    vigente: () => true,
    alHallar: (hallazgo) => halladas.push(hallazgo),
    maximo: 40,
    plazoMs: 10_000,
    ...cambios,
  })
  return { fin, halladas, ids: halladas.map(({ conversacion }) => Number(conversacion.id.slice(0, 8))) }
}
const conocidas = async (indice = nuevo()) => {
  await indice.alDia()
  return indice.conocidas()
}

describe('texto', () => {
  it('compara sin tildes ni mayúsculas, y desde el principio de una palabra', () => {
    expect(plegar('RetenciÓN Ñame')).toBe('retencion name')
    expect(palabrasDe('  IVA  Retención iva ')).toEqual(['iva', 'retencion'])
    expect(posicionDe('iva', plegar('activa el «IVA»'))).toBe(11)
    expect(posicionDe('iva', 'activa')).toBe(-1)
    expect(posicionDe('.env', 'mira prod.env')).toBe(9)
  })

  it('recorta alrededor de la coincidencia, sin controles ni bidireccionales', () => {
    const texto = `${'antes '.repeat(30)}la retención\n\u001b[31m en la\u202e fuente ${'después '.repeat(50)}`
    const trozo = trozoDe(texto, ['retencion', 'ausente'], 60)
    expect(trozo).toMatch(/^…antes .*la retención \[31m/)
    expect(trozo).not.toMatch(/[\p{Cc}\p{Cf}]/u)
    expect(trozoDe('ﬁn del İVA', ['fin'], 40)).toBe('ﬁn del İVA')
    expect(enUnaLinea('👩‍🚀 uno dos', 3)).toMatch(/…$/)
  })
})

describe('índice de conversaciones', () => {
  it('guarda ruta, id, carpeta, fecha, título y primer encargo; nada más de lo dicho, y solo para el usuario', async () => {
    await una(1, {
      titulo: 'Un título',
      turnos: [{ usuario: 'primer encargo', agente: 'respuesta reservada', resultado: 'salida reservada' }],
    })
    const indice = nuevo()
    expect(await conocidas(indice)).toEqual([
      expect.objectContaining({
        id: idInventado(1),
        agente: 'claude',
        carpeta: '/casa/app',
        fecha: HOY - DIA,
        titulo: 'Un título',
        encargo: 'primer encargo',
      }),
    ])
    await indice.preparar(() => true)
    const guardado = await readFile(archivo, 'utf8')
    expect(guardado).toContain('primer encargo')
    expect(guardado).toContain('"lineas":[')
    expect(guardado).not.toContain('reservada')
    expect((await stat(archivo)).mode & 0o777).toBe(0o600)
  })

  it('deja fuera subagentes, sesiones sin persona y lo que no entiende', async () => {
    await una(1)
    await una(2, { entrada: 'sdk-cli' })
    await una(3, { lateral: true })
    await una(4, { turnos: [] })
    await una(5, { entrada: 'claude-desktop' })
    const carpeta = join(claude, 'projects/-casa-app')
    await writeFile(join(carpeta, `${idInventado(6)}.jsonl`), 'esto no es JSON\n{"type":\n[]\nnull\n')
    await writeFile(join(carpeta, `${idInventado(7)}.jsonl`), '')
    await writeFile(join(carpeta, 'agent-abc.jsonl'), lineasDeClaude({ n: 8, carpeta: '/x', fecha: HOY, turnos: [] }))
    await mkdir(join(carpeta, idInventado(1), 'subagents'), { recursive: true })
    await una(9)
    await chmod(join(carpeta, `${idInventado(9)}.jsonl`), 0)
    expect((await conocidas()).map(({ id }) => id)).toEqual([idInventado(1), idInventado(5)])
  })

  it('la que se abrió con el informe de arranque se llama por su título o por lo siguiente que se pidió', async () => {
    const informe = 'Dame el informe de app. '.repeat(20)
    const abierta = (...pedidos: string[]) => ({
      turnos: [informe, ...pedidos].map((usuario) => ({ usuario, agente: 'hecho' })),
    })
    await una(1, { ...abierta('arregla el menú'), titulo: 'Menú roto' })
    await una(2, abierta('arregla el menú'))
    await una(3, abierta())
    await una(4, { titulo: 'Otro título' })
    const base = { carpeta: '/casa/app', agente: 'listo' }
    await escribirCodex(codex, { ...base, n: 5, fecha: HOY - 5 * DIA, usuario: informe, despues: 'sube la rama' })
    await escribirCodex(codex, { ...base, n: 6, fecha: HOY - 6 * DIA, usuario: informe })
    const corto = enUnaLinea(informe, 160)
    const con = () => crearIndice(archivo, { claude, codex, cuentas: raiz }, (encargo) => encargo === corto)
    const nombres = (await conocidas(con())).map(({ encargo, titulo }) => encargo ?? titulo)
    expect(nombres).toEqual(['Menú roto', 'arregla el menú', corto, 'encargo 4', 'sube la rama', corto])
    // Queda guardado: cambiar luego el texto en la configuración no las devuelve a como estaban.
    expect((await conocidas()).map(({ encargo, titulo }) => encargo ?? titulo)).toEqual(nombres)
    expect((await buscar('menu', {}, con())).ids).toEqual([1, 2])
  })

  it('de Codex, las de una persona, también comprimidas', async () => {
    const base = { carpeta: '/casa/app', fecha: HOY, usuario: 'arregla el menú', agente: 'listo' }
    await escribirCodex(codex, { ...base, n: 1 })
    await escribirCodex(codex, { ...base, n: 2, comprimida: true, fecha: HOY - DIA })
    await escribirCodex(codex, { ...base, n: 3, source: 'exec' })
    await escribirCodex(codex, { ...base, n: 4, source: { subagent: {} } })
    await escribirCodex(codex, { ...base, n: 5, origen: 'automation' })
    const todas = await conocidas()
    expect(todas.map(({ id, agente, encargo }) => [id, agente, encargo])).toEqual([
      [idInventado(1), 'codex', 'arregla el menú'],
      [idInventado(2), 'codex', 'arregla el menú'],
    ])
  })

  it('la carpeta sale del registro: la del proyecto, aunque la sesión cambiara de sitio', async () => {
    const ruta = await una(1)
    const otra = lineasDeClaude({ n: 1, carpeta: '/casa/app/dentro', fecha: HOY, turnos: [{ usuario: 'primero' }] })
    await writeFile(ruta, otra + lineasDeClaude({ n: 1, carpeta: '/casa/app', fecha: HOY, turnos: [] }))
    expect((await conocidas())[0]!.carpeta).toBe('/casa/app')
  })

  it('en una larga, un `cd` a mitad tampoco cambia la carpeta', async () => {
    const ruta = await una(1)
    const relleno = `${JSON.stringify({ type: 'progress', dato: 'x'.repeat(2_000) })}\n`.repeat(150)
    const luego = lineasDeClaude({ n: 1, carpeta: '/casa/app/packages/x', fecha: HOY, turnos: [{ usuario: 'sigue' }] })
    await writeFile(ruta, (await readFile(ruta, 'utf8')) + relleno + luego)
    expect((await conocidas())[0]!.carpeta).toBe('/casa/app')
  })

  it('una que no se dejó leer vuelve a salir cuando se deja, aunque no cambie', async () => {
    const ruta = await una(1)
    await chmod(ruta, 0)
    expect(await conocidas()).toEqual([])
    await chmod(ruta, 0o600)
    expect(await conocidas()).toHaveLength(1)
  })

  it('solo vuelve a leer lo que cambió, y olvida lo que ya no está', async () => {
    const primera = await una(1)
    const segunda = await una(2)
    await conocidas()
    // Mismo tamaño y fecha: no se mira, así que no se nota.
    const { mtimeMs } = await stat(primera)
    await writeFile(primera, (await readFile(primera, 'utf8')).replace('encargo 1', 'encargo 9'))
    await utimes(primera, mtimeMs / 1_000, mtimeMs / 1_000)
    await appendFile(segunda, `${JSON.stringify({ type: 'custom-title', customTitle: 'Puesto a mano' })}\n`)
    const despues = await conocidas()
    expect(despues.map(({ encargo, titulo }) => [encargo, titulo])).toEqual([
      ['encargo 1', null],
      ['encargo 2', 'Puesto a mano'],
    ])
    await rm(primera)
    expect(await conocidas()).toHaveLength(1)
  })

  it('mira las demás cuentas de Claude, solo en `projects`; la misma en dos es la última que se tocó', async () => {
    const en = (cuenta: string) => join(raiz, cuenta)
    const base = { carpeta: '/casa/app', turnos: [{ usuario: 'hola' }] }
    await una(1)
    await escribirClaude(en('.claude-dos'), { ...base, n: 1, fecha: HOY })
    await escribirClaude(en('.claude-dos'), { ...base, n: 2, fecha: HOY - 9 * DIA })
    await escribirClaude(en('.claude-dos/copia'), { ...base, n: 3, fecha: HOY })
    await escribirClaude(en('otra'), { ...base, n: 4, fecha: HOY })
    await mkdir(en('.claude-vacia'))
    expect((await conocidas()).map(({ ruta }) => ruta.slice(raiz.length))).toEqual([
      `/.claude-dos/projects/-casa-app/${idInventado(1)}.jsonl`,
      `/.claude-dos/projects/-casa-app/${idInventado(2)}.jsonl`,
    ])
  })

  it('un índice corrupto o de otra versión se rehace', async () => {
    await una(1)
    for (const malo of ['{', '{"v":0,"entradas":[]}', '{"v":1,"entradas":[{"conversacion":{"id":"; rm"}}]}']) {
      await writeFile(archivo, malo)
      expect(await conocidas()).toHaveLength(1)
    }
  })
})

describe('buscar en las conversaciones', () => {
  it('todas las palabras en lo que se dijo, aunque sea en mensajes distintos; ni en resultados ni en avisos', async () => {
    await una(1, { turnos: [{ usuario: 'hola', agente: 'el IVA va aparte' }, { usuario: 'y la ReteFuénte' }] })
    await una(2, { turnos: [{ usuario: 'hola', agente: 'solo IVA', resultado: 'retefuente' }] })
    await una(3, { turnos: [{ usuario: 'hola', agente: 'activa retefuente' }] })
    const { ids, fin, halladas } = await buscar('iva retefuente')
    expect(ids).toEqual([1])
    expect(halladas[0]!.trozo).toBe('el IVA va aparte')
    expect(fin).toBe('completa')
    expect((await buscar('interno')).ids).toEqual([])
  })

  it('primero las que lo dicen en el encargo, el título o la carpeta; en cada grupo, las recientes', async () => {
    await una(1, { turnos: [{ usuario: 'otra cosa', agente: 'la factura' }] })
    await una(2, { turnos: [{ usuario: 'otra cosa', agente: 'factura' }] })
    await una(3, { turnos: [{ usuario: 'revisa la factura' }] })
    await una(4, { titulo: 'Factura electrónica' })
    await una(5, { carpeta: '/casa/factura' })
    const { ids, halladas } = await buscar('factura')
    expect(ids).toEqual([3, 4, 5, 1, 2])
    expect(halladas.map(({ trozo }) => trozo)).toEqual([null, 'Factura electrónica', null, 'la factura', 'factura'])
  })

  it('con un proyecto, solo las de su carpeta o de dentro, también a través de un enlace', async () => {
    await mkdir(join(raiz, 'real/dentro'), { recursive: true })
    await symlink(join(raiz, 'real'), join(raiz, 'enlace'))
    await una(1, { carpeta: join(raiz, 'real') })
    await una(2, { carpeta: join(raiz, 'enlace/dentro') })
    await una(3, { carpeta: join(raiz, 'realmente') })
    expect((await buscar('encargo', { carpeta: join(raiz, 'real') })).ids).toEqual([1, 2])
    expect((await buscar('encargo', { carpeta: join(raiz, 'enlace') })).ids).toEqual([1, 2])
  })

  it('encuentra lo de Codex, comprimido o no', async () => {
    const base = { carpeta: '/casa/app', usuario: 'hola', agente: 'la retención' }
    await escribirCodex(codex, { ...base, n: 1, fecha: HOY, comprimida: true })
    await escribirCodex(codex, { ...base, n: 2, fecha: HOY - DIA })
    expect((await buscar('retencion')).ids).toEqual([2, 1])
    expect((await buscar('secreta')).ids).toEqual([])
    expect((await buscar('retefuente')).ids).toEqual([])
  })

  it('sigue lo que crece, y si se reescribe lo recorre de nuevo', async () => {
    const indice = nuevo()
    const ruta = await una(1)
    expect((await buscar('novedad', {}, indice)).ids).toEqual([])
    const linea = (texto: string) =>
      lineasDeClaude({ n: 1, carpeta: '/casa/app', fecha: HOY, turnos: [{ usuario: 'hola', agente: texto }] })
    // La última línea, a medio escribir.
    await appendFile(ruta, linea('una novedad').trimEnd().slice(0, -5))
    expect((await buscar('novedad', {}, indice)).ids).toEqual([])
    await writeFile(ruta, linea(`${'relleno '.repeat(400)} novedad`))
    expect((await buscar('novedad', {}, indice)).ids).toEqual([1])
    await writeFile(ruta, linea('corta'))
    expect((await buscar('novedad', {}, indice)).ids).toEqual([])
    expect((await buscar('corta', {}, indice)).ids).toEqual([1])
  })

  it('se salta una línea descomunal y sigue con las de detrás', async () => {
    const ruta = await una(1)
    await appendFile(ruta, `{"type":"attachment","datos":"${'A'.repeat(13 * 1024 * 1024)}"}\n`)
    await appendFile(ruta, lineasDeClaude({ n: 1, carpeta: '/casa/app', fecha: HOY, turnos: [{ agente: 'detrás' }] }))
    expect((await buscar('detras')).ids).toEqual([1])
  })

  it('se detiene al buscar otra cosa, al acabarse el plazo y al llegar al máximo', async () => {
    for (let n = 1; n <= 6; n++) await una(n, { turnos: [{ usuario: 'hola', agente: 'aguacate' }] })
    const indice = nuevo()
    await indice.alDia()
    let vigente = true
    const cancelada = await buscar(
      'aguacate',
      { vigente: () => vigente, alHallar: vi.fn(() => (vigente = false)) },
      indice,
    )
    expect(cancelada.fin).toBe('parcial')
    expect((await buscar('aguacate', { plazoMs: 0 }, indice)).fin).toBe('parcial')
    const { ids, fin } = await buscar('aguacate', { maximo: 2 }, indice)
    expect([ids, fin]).toEqual([[1, 2], 'parcial'])
    expect((await buscar('a', {}, indice)).ids).toEqual([])
  })

  it('un archivo que desaparece a mitad no la detiene', async () => {
    const ruta = await una(1, { turnos: [{ usuario: 'hola', agente: 'aguacate' }] })
    await una(2, { turnos: [{ usuario: 'hola', agente: 'aguacate' }] })
    const indice = nuevo()
    await indice.alDia()
    await rm(ruta)
    vi.spyOn(indice, 'alDia').mockResolvedValue()
    expect((await buscar('aguacate', {}, indice)).ids).toEqual([2])
  })

  it('prepararse en memoria deja lo dicho listo, y se puede dejar a medias', async () => {
    const ruta = await una(1, { turnos: [{ usuario: 'hola', agente: 'aguacate' }] })
    const indice = nuevo()
    await indice.alDia()
    await indice.preparar(() => false, true)
    await indice.preparar(() => true, true)
    await rm(ruta)
    vi.spyOn(indice, 'alDia').mockResolvedValue()
    expect((await buscar('aguacate', {}, indice)).ids).toEqual([1])
  })
})
