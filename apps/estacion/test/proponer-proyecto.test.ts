import { chmod, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { proponerProyecto, type ContextoPropuesta } from '../src/main/proponer-proyecto.js'
import { AGENTES_POR_DEFECTO, type ProyectoConfig } from '../src/shared/config-tipos.js'

let casa: string
beforeEach(async () => {
  casa = await realpath(await mkdtemp(join(tmpdir(), 'fi-proponer-')))
})
afterEach(() => rm(casa, { recursive: true, force: true }))

const escribir = async (relativa: string, texto = '') => {
  await mkdir(dirname(join(casa, relativa)), { recursive: true })
  await writeFile(join(casa, relativa), texto)
}
const instalar = async (relativa: string) => {
  await escribir(relativa)
  await chmod(join(casa, relativa), 0o755)
}
const proyecto = (carpeta: string): ProyectoConfig => ({ id: 'x', nombre: 'X', carpeta, procesos: [], bucles: [] })
/** Con CLI de nombre inventado: las de este Mac no cuentan. */
const AGENTES = AGENTES_POR_DEFECTO.map((uno) => ({ ...uno, comando: `${uno.comando}-de-prueba` }))
const proponer = (relativa: string, cambios: Partial<ContextoPropuesta> = {}) =>
  proponerProyecto(relativa.startsWith('/') ? relativa : join(casa, relativa), {
    casa,
    ruta: '/usr/bin:bin-relativa',
    agentes: AGENTES,
    proyectos: [],
    ids: new Set(),
    ...cambios,
  })
const carpetaDe = async (...args: Parameters<typeof proponer>) => {
  const mirada = await proponer(...args)
  return mirada && 'proyecto' in mirada ? mirada.proyecto.carpeta : mirada
}
const comandosDe = async (relativa: string) => {
  const mirada = await proponer(relativa)
  if (mirada === null || !('proyecto' in mirada)) throw new Error('no se ofrece')
  const { procesos, verificar } = mirada.proyecto
  return [procesos.map(({ comando, agente }) => comando ?? agente).join(' '), verificar ?? null]
}

describe('qué carpeta se ofrece', () => {
  it('la raíz de su repositorio o, sin él, la propia', async () => {
    await mkdir(join(casa, 'repo/.git'), { recursive: true })
    await mkdir(join(casa, 'repo/src/hondo'), { recursive: true })
    await mkdir(join(casa, 'suelta'))
    expect(await carpetaDe('repo/src/hondo')).toBe('~/repo')
    expect(await carpetaDe('suelta')).toBe('~/suelta')
  })

  it('ni la personal, ni lo que la contiene, ni la raíz, ni lo de fi, ni lo que no existe', async () => {
    await mkdir(join(casa, '.fi/intentos'), { recursive: true })
    for (const una of ['.', '..', '/', '.fi', '.fi/intentos', 'no-existe']) expect(await proponer(una)).toBeNull()
  })

  it('con la carpeta personal en Git, la propia', async () => {
    await mkdir(join(casa, '.git'))
    await mkdir(join(casa, 'web'))
    expect(await carpetaDe('web')).toBe('~/web')
    expect(await proponer('.')).toBeNull()
  })

  it('nada si ya es de un proyecto, también a través de un enlace', async () => {
    await mkdir(join(casa, 'repo/.git'), { recursive: true })
    await mkdir(join(casa, 'repo/src'))
    await symlink('repo', join(casa, 'enlace'))
    for (const suya of ['~/repo', '~/repo/', '~/enlace', join(casa, 'repo')]) {
      expect(await proponer('repo/src', { proyectos: [proyecto(suya)] })).toBeNull()
    }
    expect(await proponer('enlace', { proyectos: [proyecto('~/repo')] })).toBeNull()
    expect(await carpetaDe('repo', { proyectos: [proyecto('~/rep'), proyecto('~'), proyecto('/')] })).toBe('~/repo')
  })

  it('un repositorio propio dentro de un proyecto es otro; un worktree o una subcarpeta, no', async () => {
    await mkdir(join(casa, 'todo/repo/.git'), { recursive: true })
    await mkdir(join(casa, 'todo/suelta'))
    await escribir('todo/copia/.git', `gitdir: ${casa}/todo/repo/.git/worktrees/copia\n`)
    const proyectos = [proyecto('~/todo')]
    expect(await carpetaDe('todo/repo', { proyectos })).toBe('~/todo/repo')
    expect(await proponer('todo/suelta', { proyectos })).toBeNull()
    expect(await proponer('todo/copia', { proyectos })).toBeNull()
  })
})

describe('nombre e id', () => {
  it.each([
    ['Mi Páginá (2)', 'Mi Páginá (2)', 'mi-pagina-2'],
    ['日本語', '日本語', 'proyecto'],
    ['a'.repeat(80), 'a'.repeat(64), 'a'.repeat(32)],
    ['web', 'web', 'web-3'],
    [' $(rm -rf ~) ', '$(rm -rf ~)', 'rm-rf'],
  ])('%j', async (carpeta, nombre, id) => {
    await mkdir(join(casa, carpeta))
    const mirada = await proponer(carpeta, { ids: new Set(['web', 'web-2']) })
    expect(mirada).toMatchObject({ proyecto: { id, nombre, carpeta: `~/${carpeta}` } })
  })

  it('una ruta con lo que no se ve no se añade, y se dice', async () => {
    for (const raro of ['we\u202eb', 'a\nb', 'x\u200by']) {
      await mkdir(join(casa, raro))
      const mirada = await proponer(raro)
      expect(mirada).toMatchObject({ motivo: 'su ruta lleva caracteres que no se ven' })
      expect((mirada as { nombre: string }).nombre).toMatch(/^[a-z ]+$/)
    }
  })
})

describe('qué se propone', () => {
  const paquete = (scripts: unknown, resto = {}) => JSON.stringify({ scripts, ...resto })

  it('los agentes instalados, con el id que tengan en la configuración', async () => {
    await mkdir(join(casa, 'web'))
    expect(await comandosDe('web')).toEqual(['', null])
    await instalar('.local/bin/claude-de-prueba')
    await escribir('bin/codex-de-prueba')
    expect(await comandosDe('web')).toEqual(['claude', null])
    await instalar('.nvm/versions/node/v24.0.0/bin/codex-de-prueba')
    expect(await comandosDe('web')).toEqual(['claude codex', null])

    await instalar('mio/lanzador')
    const agentes = [{ ...AGENTES[0]!, id: 'mio', nombre: 'Mío', comando: '~/mio/lanzador auto' }]
    const mirada = await proponer('web', { agentes })
    expect(mirada).toMatchObject({ proyecto: { procesos: [{ id: 'mio', nombre: 'Mío', agente: 'mio' }] } })
  })

  it.each([
    ['package-lock.json', 'npm'],
    ['pnpm-lock.yaml', 'pnpm'],
    ['yarn.lock', 'yarn'],
    ['bun.lock', 'bun'],
  ])('package.json con %s: %s', async (candado, gestor) => {
    await escribir('web/package.json', paquete({ dev: 'vite', test: 'vitest run', postinstall: 'rm -rf ~' }))
    await escribir(`web/${candado}`)
    expect(await comandosDe('web')).toEqual([`${gestor} run dev`, `${gestor} run test`])
  })

  it('sin saber el gestor, nada; con dos candados manda `packageManager`', async () => {
    await escribir('web/package.json', paquete({ dev: 'vite' }))
    expect(await comandosDe('web')).toEqual(['', null])
    await escribir('web/yarn.lock')
    await escribir('web/package-lock.json')
    expect(await comandosDe('web')).toEqual(['', null])
    await escribir('web/package.json', paquete({ dev: 'vite' }, { packageManager: 'pnpm@10.1.0' }))
    expect(await comandosDe('web')).toEqual(['pnpm run dev', null])
  })

  it.each(['vitest', 'jest --watch', 'jest --watchAll', 'echo "Error: no test specified" && exit 1', '', 3])(
    'el guion de pruebas %j no verifica nada',
    async (test) => {
      await escribir('web/package.json', paquete({ test }))
      await escribir('web/package-lock.json')
      expect(await comandosDe('web')).toEqual(['', null])
    },
  )

  it.each(['no es json', 'null', '{"scripts":null}', '[]'])('un package.json con %j no rompe nada', async (texto) => {
    await escribir('web/package.json', texto)
    await escribir('web/package-lock.json')
    expect(await comandosDe('web')).toEqual(['', null])
  })

  it.each([
    [{ 'Cargo.toml': '' }, '', 'cargo test'],
    [{ 'go.mod': '' }, '', 'go test ./...'],
    [{ 'pyproject.toml': '[tool.pytest.ini_options]\n' }, '', 'pytest'],
    [{ 'pyproject.toml': '[project]\n' }, '', null],
    [{ 'conftest.py': '', 'uv.lock': '' }, '', 'uv run pytest'],
    [{ 'pytest.ini': '', 'poetry.lock': '' }, '', 'poetry run pytest'],
    [{ 'setup.cfg': '[tool:pytest]\n', '.venv/bin/pytest': '' }, '', '.venv/bin/pytest'],
    [{ Makefile: 'test := 1\nall:\n' }, '', null],
    [{ Makefile: '.PHONY: dev test\ndev: build\n\t./x\ntest:\n\t./y\n' }, 'make dev', 'make test'],
    [{ 'go.mod': '', Makefile: 'test:\n\tgo test\n' }, '', 'go test ./...'],
    [{ 'go.mod': '', 'Cargo.toml': '' }, '', null],
    [{ 'go.mod': '', 'Cargo.toml': '', Makefile: 'test:\n' }, '', 'make test'],
  ])('%j', async (archivos, procesos, verificar) => {
    for (const [archivo, texto] of Object.entries(archivos)) await escribir(`p/${archivo}`, texto)
    expect(await comandosDe('p')).toEqual([procesos, verificar])
  })
})
