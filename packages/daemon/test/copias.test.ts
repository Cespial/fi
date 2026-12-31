import { execFileSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  truncateSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { Copias } from '../src/intentos/copias.js'
import { correr, elegirGit } from '../src/intentos/git.js'
import { Medidor, type Medida } from '../src/intentos/medidor.js'

const ID = 'abcdefabcdefabcd'
let raiz: string
let repo: string
let copias: Copias

const git = (cwd: string, ...args: string[]) =>
  execFileSync('/usr/bin/git', ['-C', cwd, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()

function nuevo(nombre: string): string {
  const ruta = join(raiz, nombre)
  mkdirSync(ruta)
  git(ruta, 'init', '-q', '-b', 'main')
  git(ruta, 'config', 'user.name', 'Yo')
  git(ruta, 'config', 'user.email', 'yo@x')
  writeFileSync(join(ruta, 'a.txt'), 'base\n')
  guardar(ruta)
  return ruta
}
function guardar(ruta: string): void {
  git(ruta, 'add', '-A')
  git(ruta, 'commit', '-qm', 'x')
}
async function crear(origen = repo): Promise<Medida> {
  const base = git(origen, 'rev-parse', 'HEAD')
  const copia = await copias.crear(ID, realpathSync(origen), { rama: 'fi/x', base })
  return { repo: await copias.repo(ID), copia, rama: 'fi/x', base, titulo: 'X', verificar: null }
}

beforeEach(() => {
  raiz = realpathSync(mkdtempSync(join(tmpdir(), 'fi-copias-')))
  repo = nuevo('repo')
  copias = new Copias(join(raiz, 'datos'))
})
afterEach(() => rmSync(raiz, { recursive: true, force: true }))

describe('mirar: lo que impide un intento se dice antes de crear nada', () => {
  it('dice raíz, subcarpeta, rama y si hay algo sin commit', async () => {
    const commit = git(repo, 'rev-parse', 'HEAD')
    expect(await copias.mirar(repo)).toEqual({
      raiz: repo,
      sub: '',
      commit,
      rama: 'main',
      sinGuardar: false,
      pesa: 4_101,
    })
    mkdirSync(join(repo, 'apps/web'), { recursive: true })
    writeFileSync(join(repo, 'apps/web/b'), '1\n')
    await expect(copias.mirar(join(repo, 'apps/web'))).rejects.toThrow('no está en el último commit')
    guardar(repo)
    writeFileSync(join(repo, 'nuevo'), 'x')
    git(repo, 'checkout', '-q', '--detach')
    expect(await copias.mirar(join(repo, 'apps/web'))).toMatchObject({ sub: 'apps/web', rama: null, sinGuardar: true })
  })

  it('sin repositorio, sin commits, con LFS, submódulos, clon parcial o los datos de fi dentro', async () => {
    const suelta = join(raiz, 'suelta')
    mkdirSync(suelta)
    await expect(copias.mirar(suelta)).rejects.toThrow('no está en un repositorio')
    git(suelta, 'init', '-q')
    await expect(copias.mirar(suelta)).rejects.toThrow('no tiene ningún commit')
    const conSubmodulo = nuevo('sub')
    git(conSubmodulo, '-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', repo, 'dep')
    guardar(conSubmodulo)
    await expect(copias.mirar(conSubmodulo)).rejects.toThrow('submódulos')
    await expect(new Copias(join(repo, '.fi')).mirar(repo)).rejects.toThrow('datos de fi')
    git(repo, 'config', 'remote.origin.promisor', 'true')
    await expect(copias.mirar(repo)).rejects.toThrow('clon parcial')
    git(repo, 'config', '--unset', 'remote.origin.promisor')
    writeFileSync(join(repo, '.gitattributes'), '*.txt filter=cifrado\n')
    guardar(repo)
    await expect(copias.mirar(repo)).rejects.toThrow('a.txt pasa por un filtro de Git (¿LFS?)')
  })

  it('mirar no ejecuta nada de lo que nombre el repositorio, venga de donde venga el atributo', async () => {
    const marca = join(raiz, 'ejecutado')
    const guion = join(raiz, 'guion')
    writeFileSync(guion, `#!/bin/sh\necho "$0 $*" >> '${marca}'\ncat\n`, { mode: 0o755 })
    for (const clave of [
      'filter.x.clean',
      'filter.x.smudge',
      'filter.x=y.clean',
      'diff.x.textconv',
      'diff.x.command',
    ]) {
      git(repo, 'config', clave, guion)
    }
    for (const clave of ['core.fsmonitor', 'diff.external', 'core.pager']) git(repo, 'config', clave, guion)
    git(repo, 'config', 'filter.x.required', 'true')
    git(repo, 'config', 'filter.p.process', guion)
    for (const gancho of ['post-index-change', 'reference-transaction', 'post-checkout', 'fsmonitor-watchman']) {
      writeFileSync(join(repo, '.git/hooks', gancho), readFileSync(guion), { mode: 0o755 })
    }
    // Del mismo tamaño y otra fecha: Git tiene que leerlo para saber si cambió.
    const tocar = (nombre: string) => utimesSync(join(repo, nombre), 1_000, 1_000)
    writeFileSync(join(repo, 'solo-indice'), 'x\n')
    git(repo, 'add', 'solo-indice')
    git(repo, 'config', 'core.hooksPath', join(repo, '.git/hooks'))
    rmSync(marca, { force: true })
    const casos: Array<[archivo: string, texto: string]> = [
      ['.gitattributes', '* filter=x diff=x\n'],
      ['.gitattributes', '* filter=x=y\n'],
      ['.gitattributes', '* filter=p\n'],
      ['.git/info/attributes', 'solo-indice filter=x diff=x\n'],
    ]
    for (const [archivo, texto] of casos) {
      mkdirSync(join(repo, '.git/info'), { recursive: true })
      writeFileSync(join(repo, archivo), texto)
      tocar('a.txt')
      tocar('solo-indice')
      expect(await copias.mirar(repo)).toMatchObject({ sinGuardar: true })
      expect(existsSync(marca), `${archivo}: ${texto}`).toBe(false)
      rmSync(join(repo, archivo))
    }
    await crear()
    expect(existsSync(marca)).toBe(false)
  })

  it('un filtro con un nombre que no es texto tampoco se ejecuta', async () => {
    const marca = join(raiz, 'ejecutado')
    const orden = `\tclean = touch '${marca}'; cat\n`
    const config = join(repo, '.git/config')
    const nombre = Buffer.from([0x78, 0xff])
    writeFileSync(
      config,
      Buffer.concat([readFileSync(config), Buffer.from('[filter "'), nombre, Buffer.from(`"]\n${orden}`)]),
    )
    writeFileSync(join(repo, 'solo-indice'), 'x\n')
    git(repo, 'add', 'solo-indice')
    mkdirSync(join(repo, '.git/info'), { recursive: true })
    const regla = Buffer.concat([Buffer.from('solo-indice filter='), nombre, Buffer.from('\n')])
    writeFileSync(join(repo, '.git/info/attributes'), regla)
    utimesSync(join(repo, 'solo-indice'), 1_000, 1_000)
    await copias.mirar(repo).catch(() => undefined)
    expect(existsSync(marca)).toBe(false)
    await expect(copias.mirar(repo)).rejects.toThrow('un filtro')
  })

  it('no entra en un repositorio anidado, aunque solo esté en el índice y su configuración lo pida', async () => {
    const marca = join(raiz, 'ejecutado')
    const dentro = nuevo('repo/dentro')
    git(dentro, 'config', 'filter.x.clean', `touch '${marca}'; cat`)
    git(dentro, 'config', 'core.fsmonitor', `touch '${marca}'; false`)
    writeFileSync(join(dentro, '.git/info/attributes'), '* filter=x\n')
    git(repo, 'add', 'dentro')
    git(repo, 'config', 'submodule.dentro.ignore', 'none')
    writeFileSync(join(repo, '.gitmodules'), '[submodule "dentro"]\n\tpath = dentro\n\turl = ./x\n\tignore = none\n')
    utimesSync(join(dentro, 'a.txt'), 1_000, 1_000)
    rmSync(marca, { force: true })
    await copias.mirar(repo).catch(() => undefined)
    expect(existsSync(marca)).toBe(false)
    await expect(copias.mirar(repo)).rejects.toThrow('submódulos')
  })

  it('sin sitio en el disco lo dice en megas', async () => {
    await expect(new Copias(join(raiz, 'datos'), 2 ** 50).mirar(repo)).rejects.toThrow(/falta espacio .* \d+ MB/)
  })
})

describe('crear', () => {
  it('un clon en su rama, sin remoto ni un solo archivo en común con el del usuario', async () => {
    writeFileSync(join(repo, '.git/info/exclude'), 'privado\n')
    git(repo, 'tag', 'v1')
    const { copia, repo: suyo, base } = await crear()
    expect(git(copia, 'symbolic-ref', '--short', 'HEAD')).toBe('fi/x')
    expect(git(copia, 'status', '--porcelain')).toBe('')
    expect(git(copia, 'remote')).toBe('')
    expect(git(copia, 'config', 'user.email')).toBe('yo@x')
    expect(git(suyo, 'rev-parse', 'fi/x')).toBe(base)
    for (const uno of [join(copia, '.git'), suyo]) {
      expect(readFileSync(join(uno, 'info/exclude'), 'utf8')).toBe('privado\n')
      const objetos = readdirSync(join(uno, 'objects'), { recursive: true, withFileTypes: true })
      const enlaces = objetos.filter((o) => o.isFile()).map((o) => statSync(join(o.parentPath, o.name)).nlink)
      expect(enlaces.length).toBeGreaterThan(0)
      expect(new Set(enlaces)).toEqual(new Set([1]))
    }
    // Lo que tenía el usuario también sigue con un solo enlace.
    expect(git(repo, 'for-each-ref', '--format=%(refname)')).toBe('refs/heads/main\nrefs/tags/v1')
  })

  it('también desde un clon superficial o desde un worktree del usuario', async () => {
    writeFileSync(join(repo, 'b'), '2\n')
    guardar(repo)
    const corto = join(raiz, 'corto')
    git(raiz, 'clone', '-q', '--depth=1', `file://${repo}`, corto)
    const medida = await crear(corto)
    await new Medidor(medida).empezar()
    writeFileSync(join(medida.copia, 'b'), '4\n')
    await new Medidor(medida).foto(true)
    expect(await new Medidor(medida).resumen()).toMatchObject({ archivos: 1, mas: 1, menos: 1 })
    git(corto, 'fetch', '-q', medida.repo, 'fi/x')
    await copias.borrar(ID)
    const otro = join(raiz, 'otro')
    git(repo, 'worktree', 'add', '-q', '-b', 'aparte', otro)
    writeFileSync(join(otro, 'c'), 'c\n')
    guardar(otro)
    expect((await copias.mirar(otro)).rama).toBe('aparte')
    expect(readFileSync(join((await crear(otro)).copia, 'c'), 'utf8')).toBe('c\n')
  })

  it('desde otro volumen, y desde un repositorio que toma sus objetos de otro', async () => {
    const volumen = join(raiz, 'volumen')
    const imagen = join(raiz, 'v.dmg')
    const hdiutil = (...args: string[]) => execFileSync('/usr/bin/hdiutil', args, { stdio: 'ignore' })
    hdiutil('create', '-size', '20m', '-fs', 'APFS', '-volname', 'fi-prueba', imagen)
    hdiutil('attach', '-nobrowse', '-mountpoint', volumen, imagen)
    try {
      const fuera = nuevo('volumen/repo')
      expect((await copias.mirar(fuera)).pesa).toBeGreaterThan(8_000)
      const { copia, repo: suyo } = await crear(fuera)
      expect(readFileSync(join(copia, 'a.txt'), 'utf8')).toBe('base\n')
      git(suyo, 'fsck', '--strict')
      await copias.borrar(ID)
    } finally {
      hdiutil('detach', '-force', volumen)
    }
    const prestado = join(raiz, 'prestado')
    git(raiz, 'clone', '-q', '--shared', repo, prestado)
    const { copia, repo: suyo } = await crear(prestado)
    for (const uno of [join(copia, '.git'), suyo]) expect(existsSync(join(uno, 'objects/info/alternates'))).toBe(false)
    rmSync(repo, { recursive: true })
    git(copia, 'fsck', '--strict')
    git(suyo, 'fsck', '--strict')
  }, 60_000)

  it('mira otra vez el disco: desde que se aprobó pudo llenarse', async () => {
    const lleno = new Copias(join(raiz, 'datos'), 2 ** 50)
    const base = git(repo, 'rev-parse', 'HEAD')
    mkdirSync(join(raiz, 'datos'))
    await expect(lleno.crear(ID, repo, { rama: 'fi/x', base })).rejects.toThrow('falta espacio')
    expect(await copias.ids()).toEqual([])
  })

  it('si falla no queda nada, y no pisa lo que hubiera', async () => {
    await expect(copias.crear(ID, repo, { rama: 'fi/x', base: 'f'.repeat(40) })).rejects.toThrow()
    expect(existsSync(await copias.carpeta(ID))).toBe(false)
    expect(existsSync(await copias.repo(ID))).toBe(false)
    await crear()
    await expect(crear()).rejects.toThrow('ya existe')
    expect(existsSync(await copias.carpeta(ID))).toBe(true)
    await expect(copias.carpeta('../repo')).rejects.toThrow('no es de una copia')
  })
})

describe('medir', () => {
  it('una copia cambiada por un enlace no se mide, y al borrarla se borra el enlace', async () => {
    const medida = await crear()
    renameSync(medida.copia, join(raiz, 'aparte'))
    symlinkSync(repo, medida.copia)
    await expect(new Medidor(medida).foto(true)).rejects.toThrow('ya no es una carpeta')
    await copias.borrar(ID)
    expect(existsSync(join(repo, 'a.txt'))).toBe(true)
  })

  it('un cambio del mismo tamaño en el mismo segundo también se ve', async () => {
    const medida = await crear()
    await new Medidor(medida).empezar()
    for (const [vez, texto] of ['BASE\n', 'Base\n', 'bAse\n', 'baSe\n'].entries()) {
      writeFileSync(join(medida.copia, 'a.txt'), texto)
      // El segundo cambia entre el arreglo y la foto: la fecha del índice tiene que ser la de entonces.
      await new Promise((resolve) => setTimeout(resolve, 1_100))
      await new Medidor(medida).foto(true)
      expect([vez, git(medida.repo, 'show', 'fi/x:a.txt')]).toEqual([vez, texto.trim()])
    }
  })

  it('un archivo que pasa a carpeta y una carpeta que pasa a archivo', async () => {
    mkdirSync(join(repo, 'd'))
    writeFileSync(join(repo, 'd/x'), 'x\n')
    guardar(repo)
    const medida = await crear()
    await new Medidor(medida).empezar()
    rmSync(join(medida.copia, 'a.txt'))
    mkdirSync(join(medida.copia, 'a.txt'))
    writeFileSync(join(medida.copia, 'a.txt/dentro'), 'x\n')
    rmSync(join(medida.copia, 'd'), { recursive: true })
    writeFileSync(join(medida.copia, 'd'), 'x\n')
    await new Medidor(medida).foto(true)
    expect(git(medida.repo, 'ls-tree', '-r', '--name-only', 'fi/x')).toBe('a.txt/dentro\nd')
  })

  it('un repositorio ignorado en el sitio de un archivo seguido: ni enlace, ni corre nada suyo', async () => {
    const medida = await crear()
    await new Medidor(medida).empezar()
    writeFileSync(join(medida.copia, '.gitignore'), 'a.txt\n')
    const dentro = join(medida.copia, 'a.txt')
    rmSync(dentro)
    mkdirSync(dentro)
    git(dentro, 'init', '-q')
    writeFileSync(join(dentro, 'x'), 'x\n')
    writeFileSync(join(dentro, '.gitattributes'), 'x filter=mal\n')
    git(dentro, 'add', '-A')
    git(dentro, '-c', 'user.name=a', '-c', 'user.email=a@a', 'commit', '-qm', 'x')
    git(dentro, 'config', 'filter.mal.clean', `echo x >> '${raiz}/PWN'; cat`)
    for (let vez = 0; vez < 2; vez++) {
      const luego = new Date(Date.now() + 10_000 * (vez + 1))
      utimesSync(join(dentro, 'x'), luego, luego)
      await new Medidor(medida).foto(true)
      expect(git(medida.repo, 'ls-files', '--stage')).not.toContain('160000')
    }
    expect(existsSync(join(raiz, 'PWN'))).toBe(false)
    expect(git(medida.repo, 'ls-tree', '-r', '--name-only', 'fi/x')).toBe('.gitignore')
  })

  it('con otros finales de línea y otra codificación solo cambia lo que cambió, y se une sin estropear nada', async () => {
    writeFileSync(join(repo, '.gitattributes'), '*.bat text eol=crlf\n*.u16 working-tree-encoding=UTF-16\n')
    const lineas = (tres: string) => ['l1', 'l2', tres, 'l4'].join('\r\n') + '\r\n'
    writeFileSync(join(repo, 'a.bat'), lineas('l3'))
    writeFileSync(join(repo, 't.u16'), Buffer.from('\ufeffhola\nadiós\n', 'utf16le'))
    guardar(repo)
    const medida = await crear()
    await new Medidor(medida).empezar()
    writeFileSync(join(medida.copia, 'a.bat'), lineas('L3'))
    writeFileSync(join(medida.copia, 't.u16'), Buffer.from('\ufeffhola\nchao\n', 'utf16le'))
    // Los del agente no cuentan para medir.
    writeFileSync(join(medida.copia, '.gitattributes'), '* -text\n')
    await new Medidor(medida).foto(true)
    expect(await new Medidor(medida).resumen()).toMatchObject({ archivos: 3, binarios: 0, mas: 3, menos: 4 })
    expect(git(medida.repo, 'cat-file', 'blob', 'fi/x:a.bat')).not.toContain('\r')
    expect(git(medida.repo, 'cat-file', 'blob', 'fi/x:t.u16')).toBe('hola\nchao')
  })

  it('un repositorio dentro de una carpeta ignorada se cuenta archivo por archivo', async () => {
    writeFileSync(join(repo, '.gitignore'), 'datos/\n')
    guardar(repo)
    const medida = await crear()
    await new Medidor(medida).empezar()
    const datos = join(medida.copia, 'datos')
    mkdirSync(datos)
    git(datos, 'init', '-q')
    writeFileSync(join(datos, 'a'), '1')
    writeFileSync(join(datos, 'b'), '2')
    const medir = async () => {
      await new Medidor(medida).foto(true)
      return new Medidor(medida).resumen()
    }
    const antes = await medir()
    expect(antes.ignorados).toBe(2)
    writeFileSync(join(datos, 'a'), 'mucho trabajo nuevo')
    expect((await medir()).marca).not.toBe(antes.marca)
  })

  it.each([
    ['una rama', `git checkout -qb aparte; echo x > a.txt; git commit -qam x; git checkout -q fi/x`, 1],
    ['dos stash', `echo x > a.txt; git stash -q; echo y > a.txt; git stash -q`, 2],
    ['algo sin seguir en stash', `echo x > n; git stash -q -u`, 1],
    [
      'refs empaquetadas',
      `git checkout -qb aparte; rm a.txt; git commit -qam x; git checkout -q fi/x; git pack-refs --all`,
      1,
    ],
    [
      'un worktree fuera',
      `git worktree add -q ../../fuera -b otra; cd ../../fuera; echo x > n; git add n; git commit -qm x`,
      1,
    ],
    ['la rama donde se quedó', `git checkout -qb aparte; echo x > a.txt; git commit -qam x`, 0],
    ['una rama con lo mismo que su carpeta', `echo x > a.txt; git commit -qam x; git branch igual`, 0],
    ['sin su .git', `rm -rf .git`, 0],
  ])('trabajo aparte: %s', async (_nombre, guion, cuantos) => {
    const medida = await crear()
    await new Medidor(medida).empezar()
    execFileSync('/bin/sh', ['-c', guion], { cwd: medida.copia, stdio: 'ignore' })
    await new Medidor(medida).foto(true)
    expect(await new Medidor(medida).resumen()).toMatchObject({ aparte: cuantos })
  })

  it.each([
    ['HEAD es una tubería', 'rm .git/HEAD; mkfifo .git/HEAD'],
    ['packed-refs es un enlace', 'ln -sf /etc/hosts .git/packed-refs'],
    ['una ref es un enlace', 'ln -s /etc/hosts .git/refs/heads/x'],
    [
      'la carpeta del registro de stash es un enlace',
      'echo x > a.txt; git stash -q; mv .git/logs l; ln -s ../l .git/logs',
    ],
    [
      'un registro enorme',
      'echo x > a.txt; git stash -q; mkfile -n 17m .git/logs/refs/stash || truncate -s 17m .git/logs/refs/stash',
    ],
    ['refs es un enlace', 'mv .git/refs r; ln -s ../r .git/refs'],
    ['.git es un archivo', 'rm -rf .git; echo "gitdir: /tmp" > .git'],
  ])('si no se puede comprobar si hay más trabajo, se dice: %s', async (_nombre, guion) => {
    const medida = await crear()
    await new Medidor(medida).empezar()
    execFileSync('/bin/sh', ['-c', guion], { cwd: medida.copia, stdio: 'ignore' })
    await new Medidor(medida).foto(true)
    expect(await new Medidor(medida).resumen()).toMatchObject({ aparte: null })
  })

  it('un Git que murió a medias no deja la medida atascada', async () => {
    const medida = await crear()
    await new Medidor(medida).empezar()
    const candados = ['refs/fi/ultima.lock', 'refs/heads/fi/x.lock', 'index.lock', 'nuevo.lock', 'packed-refs.lock']
    for (const candado of candados) writeFileSync(join(medida.repo, candado), '')
    writeFileSync(join(medida.copia, 'a.txt'), 'otra\n')
    await new Medidor(medida).foto(true)
    expect(await new Medidor(medida).resumen()).toMatchObject({ archivos: 1 })
  })

  it('la primera foto no vuelve a leer lo que Git acaba de escribir', async () => {
    const medida = await crear()
    expect(git(medida.repo, `--work-tree=${medida.copia}`, 'diff-files')).toBe('')
    expect(git(medida.repo, 'ls-files', '--debug')).not.toMatch(/mtime: 0:0/)
  })

  it('no guarda lo que el proyecto olvidó ignorar', async () => {
    const medida = await crear()
    writeFileSync(join(medida.copia, 'enorme'), '')
    truncateSync(join(medida.copia, 'enorme'), 257 * 1024 * 1024)
    await expect(new Medidor(medida).foto(true)).rejects.toThrow('que Git no ignora')
    // Tampoco escondido en un repositorio de dentro.
    mkdirSync(join(medida.copia, 'lib'))
    git(join(medida.copia, 'lib'), 'init', '-q')
    renameSync(join(medida.copia, 'enorme'), join(medida.copia, 'lib/enorme'))
    await expect(new Medidor(medida).foto(true)).rejects.toThrow('que Git no ignora')
  })
})

describe('correr: entrada, salida, errores y tiempo acotados', () => {
  it.each([
    ['/usr/bin/printf', [], { input: 'abc', maxInputBytes: 2 }, 'entrada demasiado grande'],
    ['/usr/bin/printf', ['abcdef'], { maxStdoutBytes: 2 }, 'stdout'],
    ['/bin/sh', ['-c', 'printf abcdef >&2'], { maxStderrBytes: 2 }, 'stderr'],
    ['/bin/sh', ['-c', 'sleep 2'], { timeoutMs: 10 }, 'tiempo máximo'],
    ['/bin/sh', ['-c', 'printf detalle >&2; exit 9'], {}, 'detalle'],
    ['/no/existe', [], {}, 'no se pudo ejecutar'],
  ])('%s %j %j', async (programa, args, opciones, dice) => {
    await expect(correr(programa, 'x', args, opciones)).rejects.toThrow(dice)
  })
})

describe('elegirGit: el primero que sirva', () => {
  const uno = (nombre: string, dice: string) => {
    const ruta = join(raiz, nombre)
    writeFileSync(ruta, `#!/bin/sh\necho '${dice}'\n`, { mode: 0o755 })
    return ruta
  }
  it('salta el viejo y el que no está; si ninguno sirve, dice qué hacer', async () => {
    const viejo = uno('viejo', 'git version 2.39.5 (Apple Git-154)')
    const nuevo = uno('nuevo', 'git version 2.43.0')
    expect(await elegirGit([join(raiz, 'no-existe'), viejo, nuevo])).toBe(nuevo)
    expect(await elegirGit([uno('otro', 'git version 3.0.1')])).toMatch(/otro$/)
    await expect(elegirGit([viejo])).rejects.toThrow(/Git 2\.43 y este Mac trae 2\.39\.5/)
    await expect(elegirGit([])).rejects.toThrow('xcode-select')
  })
})
