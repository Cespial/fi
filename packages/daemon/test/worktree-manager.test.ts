import { execFile } from 'node:child_process'
import {
  chmod,
  mkdtemp,
  mkdir,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  stat,
  symlink,
  truncate,
  writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, describe, expect, it } from 'vitest'
import { WorktreeError, WorktreeManager, worktreeTestInternals } from '../src/worktree-manager.js'

const exec = promisify(execFile)
const temporales: string[] = []

async function repo(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'estacion-worktree-test-'))
  temporales.push(root)
  await exec('git', ['init', '-q', root])
  await exec('git', ['-C', root, 'config', 'user.name', 'Estacion Test'])
  await exec('git', ['-C', root, 'config', 'user.email', 'test@estacion.invalid'])
  await writeFile(join(root, 'tracked.txt'), 'base\n')
  await writeFile(join(root, '.gitignore'), 'secret.env\n')
  await exec('git', ['-C', root, 'add', 'tracked.txt', '.gitignore'])
  await exec('git', ['-C', root, 'commit', '-qm', 'base'])
  return root
}

async function trackedConsent(manager: WorktreeManager, source: string) {
  const inspection = await manager.inspectSource(source)
  expect(inspection.trackedChanges).toBe(true)
  expect(inspection.trackedRevision).not.toBeNull()
  return { baseCommit: inspection.baseCommit, revision: inspection.trackedRevision! }
}

afterEach(async () => {
  await Promise.all(temporales.splice(0).map((path) => rm(path, { recursive: true, force: true })))
})

describe('WorktreeManager', () => {
  it('acota input, stdout, stderr y tiempo en la frontera de subprocess', async () => {
    const { runTool } = worktreeTestInternals
    await expect(runTool('/usr/bin/printf', 'input', [], { input: 'abc', maxInputBytes: 2 })).rejects.toMatchObject({
      code: 'RESOURCE_LIMIT',
      message: expect.stringContaining('entrada demasiado grande'),
    } satisfies Partial<WorktreeError>)
    await expect(runTool('/usr/bin/printf', 'stdout', ['abcdef'], { maxStdoutBytes: 2 })).rejects.toMatchObject({
      code: 'RESOURCE_LIMIT',
      message: expect.stringContaining('stdout'),
    } satisfies Partial<WorktreeError>)
    await expect(
      runTool('/bin/sh', 'stderr', ['-c', 'printf abcdef >&2'], { maxStderrBytes: 2 }),
    ).rejects.toMatchObject({
      code: 'RESOURCE_LIMIT',
      message: expect.stringContaining('stderr'),
    } satisfies Partial<WorktreeError>)
    await expect(runTool('/bin/sh', 'timeout', ['-c', 'sleep 2'], { timeoutMs: 10 })).rejects.toMatchObject({
      code: 'RESOURCE_LIMIT',
      message: expect.stringContaining('tiempo máximo'),
    } satisfies Partial<WorktreeError>)
  })

  it('distingue éxito, exit code permitido, fallo y executable ausente', async () => {
    const { runTool } = worktreeTestInternals
    await expect(runTool('/bin/sh', 'ok', ['-c', 'printf salida; printf aviso >&2'])).resolves.toEqual({
      stdout: 'salida',
      stderr: 'aviso',
    })
    await expect(
      runTool('/bin/sh', 'permitido', ['-c', 'printf parcial; exit 7'], { allowExitCodes: [7] }),
    ).resolves.toMatchObject({ stdout: 'parcial' })
    await expect(runTool('/bin/sh', 'fallido', ['-c', 'printf detalle >&2; exit 9'])).rejects.toMatchObject({
      code: 'GIT_FAILED',
      message: expect.stringContaining('detalle'),
    } satisfies Partial<WorktreeError>)
    await expect(runTool('/ruta/que/no/existe', 'ausente', [])).rejects.toMatchObject({
      code: 'GIT_FAILED',
      message: expect.stringContaining('no se pudo ejecutar'),
    } satisfies Partial<WorktreeError>)
    await expect(runTool('/bin/sh', 'fallo stdout', ['-c', 'printf detalle-stdout; exit 8'])).rejects.toMatchObject({
      code: 'GIT_FAILED',
      message: expect.stringContaining('detalle-stdout'),
    } satisfies Partial<WorktreeError>)
  })

  it('recorta el preview por bytes incluso si termina en una secuencia UTF-8 inválida', () => {
    const { patchPreview } = worktreeTestInternals
    const boundary = Buffer.concat([Buffer.alloc(96 * 1024 - 1, 0x61), Buffer.from([0xc3])])
    const preview = patchPreview(boundary)
    expect(Buffer.byteLength(preview.value, 'utf8')).toBeLessThanOrEqual(96 * 1024)
    expect(preview.value).toMatch(/^a+$/)
    expect(preview.truncated).toBe(false)
  })

  it.each([
    ['maxArchiveEntries', { maxArchiveEntries: -1 }],
    ['maxMaterializedBytes', { maxMaterializedBytes: 1.5 }],
    ['maxArchiveBytes', { maxArchiveBytes: Number.NaN }],
    ['minFreeBytes', { minFreeBytes: Number.POSITIVE_INFINITY }],
  ])('rechaza el límite de recursos inválido %s', (_name, limits) => {
    expect(() => new WorktreeManager('/tmp/no-se-crea', limits)).toThrow(/entero no negativo/)
  })

  it('crea una rama aislada sin copiar cambios ni archivos ignorados', async () => {
    const source = await repo()
    await writeFile(join(source, 'tracked.txt'), 'cambio local\n')
    await writeFile(join(source, 'secret.env'), 'TOKEN=secreto\n')
    const data = join(await mkdtemp(join(tmpdir(), 'estacion-worktrees-')), 'worktrees')
    temporales.push(join(data, '..'))

    const info = await new WorktreeManager(data).create({
      threadId: '0123456789abcdef',
      cwd: source,
      title: 'Revisar autenticación',
    })

    expect(info.branch).toBe('estacion/0123456789abcdef-revisar-autenticacion')
    await expect(readFile(join(info.path, 'tracked.txt'), 'utf8')).resolves.toBe('base\n')
    await expect(readFile(join(info.path, 'secret.env'), 'utf8')).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('normaliza un título sin caracteres de slug y crea desde HEAD sin consentimiento', async () => {
    const source = await repo()
    const data = join(await mkdtemp(join(tmpdir(), 'estacion-worktrees-')), 'worktrees')
    temporales.push(join(data, '..'))

    const info = await new WorktreeManager(data).create({
      threadId: 'abababababababab',
      cwd: source,
      title: '🔥 !!!',
    })

    expect(info.branch).toBe('estacion/abababababababab-chat')
    expect(info.includedTrackedChanges).toBe(false)
    await expect(readFile(join(info.path, 'tracked.txt'), 'utf8')).resolves.toBe('base\n')
  })

  it('aplica solo el patch tracked cuando el usuario lo pide', async () => {
    const source = await repo()
    await writeFile(join(source, 'tracked.txt'), 'cambio tracked\n')
    await writeFile(join(source, 'sin-track.txt'), 'no copiar\n')
    const data = join(await mkdtemp(join(tmpdir(), 'estacion-worktrees-')), 'worktrees')
    temporales.push(join(data, '..'))

    const manager = new WorktreeManager(data)
    const info = await manager.create({
      threadId: 'fedcba9876543210',
      cwd: source,
      title: 'Patch',
      trackedChangesConsent: await trackedConsent(manager, source),
    })

    await expect(readFile(join(info.path, 'tracked.txt'), 'utf8')).resolves.toBe('cambio tracked\n')
    await expect(readFile(join(info.path, 'sin-track.txt'), 'utf8')).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('rechaza un filtro clean-only sin ejecutarlo al inspeccionar cambios tracked', async () => {
    const source = await repo()
    const marker = join(source, '.git', 'include-tracked-clean.ran')
    await writeFile(join(source, '.gitattributes'), 'tracked.txt filter=include-tracked-danger\n')
    await exec('/usr/bin/git', [
      '-C',
      source,
      'config',
      'filter.include-tracked-danger.clean',
      `sh -c 'printf ran > "$1"; cat' - ${marker}`,
    ])
    await exec('/usr/bin/git', ['-C', source, 'add', '.gitattributes'])
    await exec('/usr/bin/git', ['-C', source, 'commit', '-qm', 'clean-only attributes'])
    await rm(marker, { force: true })
    await writeFile(join(source, 'tracked.txt'), 'cambio local sin ejecutar filtros\n')
    const data = join(await mkdtemp(join(tmpdir(), 'estacion-worktrees-')), 'worktrees')
    temporales.push(join(data, '..'))
    const manager = new WorktreeManager(data)

    await expect(manager.probe(source)).rejects.toMatchObject({
      code: 'INVALID_WORKTREE_BINDING',
      message: expect.stringContaining('filtros Git'),
    } satisfies Partial<WorktreeError>)
    await expect(readFile(marker, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('rechaza hooks/filtros de checkout sin ejecutar código controlado por el repositorio', async () => {
    const source = await repo()
    const hookMarker = join(source, '.git', 'hooks', 'post-checkout.ran')
    const filterMarker = join(source, '.git', 'smudge.ran')
    const hook = join(source, '.git', 'hooks', 'post-checkout')
    await writeFile(hook, `#!/bin/sh\nprintf ran > "${hookMarker}"\n`)
    await chmod(hook, 0o700)
    await writeFile(join(source, '.gitattributes'), 'filtered.txt filter=danger\n')
    await writeFile(join(source, 'filtered.txt'), 'contenido original\n')
    await exec('git', [
      '-C',
      source,
      'config',
      'filter.danger.smudge',
      `sh -c 'printf ran > "$1"; cat' - ${filterMarker}`,
    ])
    await exec('git', ['-C', source, 'config', 'filter.danger.clean', 'cat'])
    await exec('git', ['-C', source, 'config', 'filter.danger.required', 'true'])
    await exec('git', ['-C', source, 'add', '.gitattributes', 'filtered.txt'])
    await exec('git', ['-C', source, 'commit', '-qm', 'danger fixtures'])
    await rm(filterMarker, { force: true })
    const data = join(await mkdtemp(join(tmpdir(), 'estacion-worktrees-')), 'worktrees')
    temporales.push(join(data, '..'))

    await expect(
      new WorktreeManager(data).create({
        threadId: '0011223344556677',
        cwd: source,
        title: 'No ejecutar repo',
      }),
    ).rejects.toMatchObject({ code: 'INVALID_WORKTREE_BINDING' } satisfies Partial<WorktreeError>)
    await expect(readFile(hookMarker, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(readFile(filterMarker, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('falla cerrado ante filtros clean-only en lugar de materializar punteros o contenido distinto', async () => {
    const source = await repo()
    const marker = join(source, '.git', 'clean-only.ran')
    await writeFile(join(source, '.gitattributes'), 'clean-only.txt filter=cleanonly\n')
    await writeFile(join(source, 'clean-only.txt'), 'contenido original\n')
    await exec('/usr/bin/git', [
      '-C',
      source,
      'config',
      'filter.cleanonly.clean',
      `sh -c 'printf ran > "$1"; cat' - ${marker}`,
    ])
    await exec('/usr/bin/git', ['-C', source, 'add', '.gitattributes', 'clean-only.txt'])
    await exec('/usr/bin/git', ['-C', source, 'commit', '-qm', 'clean filter fixture'])
    await rm(marker, { force: true })
    const data = join(await mkdtemp(join(tmpdir(), 'estacion-worktrees-')), 'worktrees')
    temporales.push(join(data, '..'))

    await expect(
      new WorktreeManager(data).create({
        threadId: '4040404040404040',
        cwd: source,
        title: 'clean only',
      }),
    ).rejects.toMatchObject({ code: 'INVALID_WORKTREE_BINDING' } satisfies Partial<WorktreeError>)
    await expect(readFile(marker, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('rechaza atributos de filtro aunque su driver solo exista en la configuración global del usuario', async () => {
    const source = await repo()
    await writeFile(join(source, '.gitattributes'), 'tracked.txt filter=external-driver\n')
    await exec('/usr/bin/git', ['-C', source, 'add', '.gitattributes', 'tracked.txt'])
    await exec('/usr/bin/git', ['-C', source, 'commit', '-qm', 'atributo LFS sin config local'])
    await expect(
      exec('/usr/bin/git', ['-C', source, 'config', '--local', '--get-regexp', '^filter\\.']),
    ).rejects.toBeDefined()

    await expect(
      new WorktreeManager(join(source, '..', 'managed-filter-attribute')).inspectSource(source),
    ).rejects.toMatchObject({
      code: 'INVALID_WORKTREE_BINDING',
      message: expect.stringContaining('atributo filter'),
    } satisfies Partial<WorktreeError>)
  })

  it.each([
    {
      name: 'export-ignore',
      attributes: 'omitido.txt export-ignore\n',
      file: 'omitido.txt',
      content: 'este archivo tracked no puede desaparecer\n',
      threadId: '1010101010101010',
    },
    {
      name: 'export-subst',
      attributes: 'version.txt export-subst\n',
      file: 'version.txt',
      content: '$Format:%H$\n',
      threadId: '2020202020202020',
    },
  ])('rechaza y limpia una materialización alterada por $name', async (fixture) => {
    const source = await repo()
    await writeFile(join(source, '.gitattributes'), fixture.attributes)
    await writeFile(join(source, fixture.file), fixture.content)
    await exec('/usr/bin/git', ['-C', source, 'add', '.gitattributes', fixture.file])
    await exec('/usr/bin/git', ['-C', source, 'commit', '-qm', fixture.name])
    const data = join(await mkdtemp(join(tmpdir(), 'estacion-worktrees-')), 'worktrees')
    temporales.push(join(data, '..'))

    await expect(
      new WorktreeManager(data).create({
        threadId: fixture.threadId,
        cwd: source,
        title: fixture.name,
      }),
    ).rejects.toMatchObject({
      code: 'INVALID_WORKTREE_BINDING',
      message: expect.stringContaining('idéntico a HEAD'),
    } satisfies Partial<WorktreeError>)
    await expect(stat(join(data, fixture.threadId))).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(
      exec('/usr/bin/git', ['-C', source, 'branch', '--list', `estacion/${fixture.threadId}-*`]),
    ).resolves.toMatchObject({ stdout: '' })
  })

  it('rechaza y limpia commits con submódulos no materializados', async () => {
    const source = await repo()
    const dependency = await repo()
    await exec('/usr/bin/git', [
      '-c',
      'protocol.file.allow=always',
      '-C',
      source,
      'submodule',
      'add',
      '-q',
      dependency,
      'vendor/dependency',
    ])
    await exec('/usr/bin/git', ['-C', source, 'commit', '-qam', 'submodule'])
    const data = join(await mkdtemp(join(tmpdir(), 'estacion-worktrees-')), 'worktrees')
    temporales.push(join(data, '..'))
    const threadId = '3030303030303030'

    await expect(new WorktreeManager(data).create({ threadId, cwd: source, title: 'submodule' })).rejects.toMatchObject(
      {
        code: 'INVALID_WORKTREE_BINDING',
        message: expect.stringContaining('submódulos'),
      } satisfies Partial<WorktreeError>,
    )
    await expect(stat(join(data, threadId))).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(
      exec('/usr/bin/git', ['-C', source, 'branch', '--list', `estacion/${threadId}-*`]),
    ).resolves.toMatchObject({ stdout: '' })
  })

  it('ignora ejecutables git/tar inyectados mediante PATH', async () => {
    const source = await repo()
    const fakeBin = await mkdtemp(join(tmpdir(), 'estacion-fake-tools-'))
    temporales.push(fakeBin)
    const marker = join(fakeBin, 'ejecutado')
    for (const command of ['git', 'tar']) {
      const executable = join(fakeBin, command)
      await writeFile(executable, `#!/bin/sh\nprintf ejecutado > "${marker}"\nexit 99\n`)
      await chmod(executable, 0o700)
    }
    const data = join(await mkdtemp(join(tmpdir(), 'estacion-worktrees-')), 'worktrees')
    temporales.push(join(data, '..'))
    const previousPath = process.env.PATH
    process.env.PATH = `${fakeBin}:${previousPath ?? ''}`

    try {
      await new WorktreeManager(data).create({
        threadId: '89abcdef01234567',
        cwd: source,
        title: 'PATH controlado',
      })
    } finally {
      process.env.PATH = previousPath
    }

    await expect(readFile(marker, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('rechaza durante inspección un patch tracked que excede el presupuesto sin crear rama', async () => {
    const source = await repo()
    await writeFile(join(source, 'tracked.txt'), `${'x'.repeat(16 * 1024 * 1024)}\n`)
    const data = join(await mkdtemp(join(tmpdir(), 'estacion-worktrees-')), 'worktrees')
    temporales.push(join(data, '..'))
    const branch = 'estacion/aabbccddeeff0011-patch-enorme'

    await expect(new WorktreeManager(data).inspectSource(source)).rejects.toMatchObject({
      code: 'RESOURCE_LIMIT',
    } satisfies Partial<WorktreeError>)
    await expect(exec('/usr/bin/git', ['-C', source, 'branch', '--list', branch])).resolves.toMatchObject({
      stdout: '',
    })
  })

  it.each([
    { name: 'cantidad de entradas', limits: { maxArchiveEntries: 1 } },
    { name: 'bytes materializados', limits: { maxMaterializedBytes: 4 } },
    { name: 'espacio libre reservado', limits: { minFreeBytes: Number.MAX_SAFE_INTEGER } },
  ])('rechaza en preflight por $name sin crear rama ni directorio', async ({ limits }) => {
    const source = await repo()
    const data = join(await mkdtemp(join(tmpdir(), 'estacion-worktrees-')), 'worktrees')
    temporales.push(join(data, '..'))
    const threadId = 'deadbeef00000001'
    const branch = `estacion/${threadId}-preflight`

    await expect(
      new WorktreeManager(data, limits).create({ threadId, cwd: source, title: 'Preflight' }),
    ).rejects.toMatchObject({ code: 'RESOURCE_LIMIT' } satisfies Partial<WorktreeError>)
    await expect(stat(join(data, threadId))).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(exec('/usr/bin/git', ['-C', source, 'branch', '--list', branch])).resolves.toMatchObject({
      stdout: '',
    })
  })

  it('aborta el pipe al superar su límite real y revierte worktree y rama', async () => {
    const source = await repo()
    const data = join(await mkdtemp(join(tmpdir(), 'estacion-worktrees-')), 'worktrees')
    temporales.push(join(data, '..'))
    const threadId = 'deadbeef00000002'
    const branch = `estacion/${threadId}-pipe-acotado`

    await expect(
      new WorktreeManager(data, { maxArchiveBytes: 1_024, minFreeBytes: 0 }).create({
        threadId,
        cwd: source,
        title: 'Pipe acotado',
      }),
    ).rejects.toMatchObject({
      code: 'RESOURCE_LIMIT',
      message: expect.stringContaining('bytes de pipe'),
    } satisfies Partial<WorktreeError>)
    await expect(stat(join(data, threadId))).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(exec('/usr/bin/git', ['-C', source, 'branch', '--list', branch])).resolves.toMatchObject({
      stdout: '',
    })
  })

  it('revalida rama, permisos y punteros Git antes de reutilizar un binding', async () => {
    const source = await repo()
    const data = join(await mkdtemp(join(tmpdir(), 'estacion-worktrees-')), 'worktrees')
    temporales.push(join(data, '..'))
    const manager = new WorktreeManager(data)
    const info = await manager.create({
      threadId: '1122334455667788',
      cwd: source,
      title: 'Binding durable',
    })

    await expect(manager.validate(info)).resolves.toMatchObject({
      commonDir: expect.stringMatching(/\.git$/),
      gitDir: expect.stringContaining('/worktrees/'),
    })
    await exec('/usr/bin/git', ['-C', info.path, 'checkout', '--detach', '--quiet'])
    await expect(manager.validate(info)).rejects.toMatchObject({
      code: 'INVALID_WORKTREE_BINDING',
      message: expect.stringContaining('rama'),
    } satisfies Partial<WorktreeError>)

    await exec('/usr/bin/git', ['-C', info.path, 'checkout', '--quiet', info.branch])
    await chmod(info.path, 0o755)
    await expect(manager.validate(info)).rejects.toMatchObject({
      code: 'INVALID_WORKTREE_BINDING',
      message: expect.stringContaining('privado'),
    } satisfies Partial<WorktreeError>)

    await chmod(info.path, 0o700)
    await writeFile(join(info.path, '.git'), 'gitdir: /tmp/repositorio-sustituido\n')
    await expect(manager.validate(info)).rejects.toMatchObject({
      code: 'INVALID_WORKTREE_BINDING',
    } satisfies Partial<WorktreeError>)
  })

  it('rechaza metadatos durables manipulados antes de consultar Git', async () => {
    const source = await repo()
    const data = join(await mkdtemp(join(tmpdir(), 'estacion-worktrees-')), 'worktrees')
    temporales.push(join(data, '..'))
    const manager = new WorktreeManager(data)
    const info = await manager.create({
      threadId: '7878787878787878',
      cwd: source,
      title: 'metadata',
    })

    for (const altered of [
      { ...info, threadId: '../escape' },
      { ...info, branch: 'main' },
      { ...info, baseCommit: 'no-es-un-commit' },
      { ...info, path: join(data, 'otra-ruta') },
    ]) {
      await expect(manager.validate(altered)).rejects.toMatchObject({
        code: 'INVALID_WORKTREE_BINDING',
      } satisfies Partial<WorktreeError>)
    }
    await expect(manager.validate(info)).resolves.toBeDefined()
  })

  it('detecta raíz fuente no canónica y base que no pertenece a la historia', async () => {
    const source = await repo()
    const unrelated = await repo()
    await writeFile(join(unrelated, 'unrelated.txt'), 'otra historia\n')
    await exec('/usr/bin/git', ['-C', unrelated, 'add', 'unrelated.txt'])
    await exec('/usr/bin/git', ['-C', unrelated, 'commit', '-qm', 'unrelated'])
    const unrelatedHead = (await exec('/usr/bin/git', ['-C', unrelated, 'rev-parse', 'HEAD'])).stdout.trim()
    const nested = join(await realpath(source), 'nested')
    await mkdir(nested)
    const data = join(await mkdtemp(join(tmpdir(), 'estacion-worktrees-')), 'worktrees')
    temporales.push(join(data, '..'))
    const manager = new WorktreeManager(data)
    const info = await manager.create({
      threadId: '9090909090909090',
      cwd: source,
      title: 'historia',
    })

    await expect(manager.validate({ ...info, repositoryRoot: nested })).rejects.toMatchObject({
      code: 'INVALID_WORKTREE_BINDING',
    } satisfies Partial<WorktreeError>)
    await expect(manager.validate({ ...info, baseCommit: unrelatedHead })).rejects.toMatchObject({
      code: 'INVALID_WORKTREE_BINDING',
    } satisfies Partial<WorktreeError>)
  })

  it('rechaza un puntero .git malformado o sobredimensionado', async () => {
    const source = await repo()
    const data = join(await mkdtemp(join(tmpdir(), 'estacion-worktrees-')), 'worktrees')
    temporales.push(join(data, '..'))
    const manager = new WorktreeManager(data)
    const info = await manager.create({
      threadId: '9191919191919191',
      cwd: source,
      title: 'puntero',
    })
    const pointer = join(info.path, '.git')
    const original = await readFile(pointer, 'utf8')

    await writeFile(pointer, 'contenido sin gitdir\n')
    await expect(manager.validate(info)).rejects.toMatchObject({
      code: 'INVALID_WORKTREE_BINDING',
    } satisfies Partial<WorktreeError>)

    await writeFile(pointer, 'x'.repeat(33 * 1024))
    await expect(manager.validate(info)).rejects.toMatchObject({
      code: 'INVALID_WORKTREE_BINDING',
    } satisfies Partial<WorktreeError>)

    await writeFile(pointer, original)
    await expect(manager.validate(info)).resolves.toBeDefined()
  })

  it('detecta manipulación del registro inverso del worktree', async () => {
    const source = await repo()
    const data = join(await mkdtemp(join(tmpdir(), 'estacion-worktrees-')), 'worktrees')
    temporales.push(join(data, '..'))
    const manager = new WorktreeManager(data)
    const info = await manager.create({
      threadId: '9292929292929292',
      cwd: source,
      title: 'registro inverso',
    })
    const access = await manager.validate(info)
    const reverse = join(access.gitDir, 'gitdir')
    const original = await readFile(reverse, 'utf8')

    await writeFile(reverse, '/tmp/worktree-ajeno/.git\n')
    await expect(manager.validate(info)).rejects.toMatchObject({
      code: 'INVALID_WORKTREE_BINDING',
      message: expect.stringContaining('registro inverso'),
    } satisfies Partial<WorktreeError>)
    await writeFile(reverse, original)
    await expect(manager.validate(info)).resolves.toBeDefined()
  })

  it('rechaza raíces fuente no directorio/no canónicas y un registro inverso symlink', async () => {
    const source = await repo()
    const data = join(await mkdtemp(join(tmpdir(), 'estacion-worktrees-')), 'worktrees')
    temporales.push(join(data, '..'))
    const manager = new WorktreeManager(data)
    const info = await manager.create({
      threadId: '9393939393939393',
      cwd: source,
      title: 'tipos de binding',
    })

    const regularFile = join(source, 'tracked.txt')
    await expect(manager.validate({ ...info, repositoryRoot: regularFile })).rejects.toMatchObject({
      code: 'INVALID_WORKTREE_BINDING',
      message: expect.stringContaining('directorio real'),
    } satisfies Partial<WorktreeError>)

    const aliasParent = join(await mkdtemp(join(tmpdir(), 'estacion-source-parent-alias-')), 'parent')
    temporales.push(join(aliasParent, '..'))
    await symlink(join(await realpath(source), '..'), aliasParent)
    const aliasedSource = join(aliasParent, basename(info.repositoryRoot))
    await expect(manager.validate({ ...info, repositoryRoot: aliasedSource })).rejects.toMatchObject({
      code: 'INVALID_WORKTREE_BINDING',
      message: expect.stringContaining('ruta real'),
    } satisfies Partial<WorktreeError>)

    const access = await manager.validate(info)
    const reverse = join(access.gitDir, 'gitdir')
    const original = await readFile(reverse, 'utf8')
    const replacement = join(source, 'reverse-replacement')
    await writeFile(replacement, original)
    await rm(reverse)
    await symlink(replacement, reverse)
    await expect(manager.validate(info)).rejects.toMatchObject({
      code: 'INVALID_WORKTREE_BINDING',
      message: expect.stringContaining('archivo regular acotado'),
    } satisfies Partial<WorktreeError>)
    await rm(reverse)
    await writeFile(reverse, original)
    await expect(manager.validate(info)).resolves.toBeDefined()
  })

  it('expone si el checkout fuente está sucio', async () => {
    const source = await repo()
    const data = join(source, '..', 'managed')
    const manager = new WorktreeManager(data)
    const canonicalSource = await realpath(source)
    await expect(manager.probe(source)).resolves.toMatchObject({ repositoryRoot: canonicalSource, dirty: false })
    await writeFile(join(source, 'tracked.txt'), 'sucio\n')
    await expect(manager.probe(source)).resolves.toMatchObject({ repositoryRoot: canonicalSource, dirty: true })
  })

  it('inspecciona cambios tracked por revisión exacta y señala untracked e ignored sin exponer sus rutas', async () => {
    const source = await repo()
    const manager = new WorktreeManager(join(source, '..', 'managed-inspection'))
    const clean = await manager.inspectSource(source)
    expect(clean).toMatchObject({
      type: 'worktree-source-inspection',
      trackedChanges: false,
      trackedRevision: null,
      trackedPatchPreview: '',
      trackedPatchTruncated: false,
      untrackedChanges: false,
    })

    await writeFile(join(source, 'secret.env'), 'TOKEN=no-exponer-ruta\n')
    const ignoredOnly = await manager.inspectSource(source)
    expect(ignoredOnly).toMatchObject({ trackedChanges: false, untrackedChanges: true })

    await writeFile(join(source, 'tracked.txt'), 'cambio que sí se puede consentir\n')
    await writeFile(join(source, 'untracked.txt'), 'no copiar\n')
    const dirty = await manager.inspectSource(source)
    expect(dirty.trackedChanges).toBe(true)
    expect(dirty.trackedRevision).toMatch(/^[0-9a-f]{64}$/)
    expect(dirty.trackedPatchPreview).toContain('cambio que sí se puede consentir')
    expect(dirty.untrackedChanges).toBe(true)
    expect(dirty).not.toHaveProperty('paths')
  })

  it('aplica sin recodificar un patch binario con bytes no UTF-8', async () => {
    const source = await repo()
    const binaryPath = join(source, 'binary.bin')
    await writeFile(binaryPath, Buffer.from([0x00, 0xff, 0x01, 0x80, 0x41]))
    await exec('/usr/bin/git', ['-C', source, 'add', 'binary.bin'])
    await exec('/usr/bin/git', ['-C', source, 'commit', '-qm', 'binary base'])
    const expected = Buffer.from([0x00, 0xfe, 0x02, 0x81, 0x42, 0x00, 0xff])
    await writeFile(binaryPath, expected)
    const data = join(await mkdtemp(join(tmpdir(), 'estacion-worktrees-')), 'worktrees')
    temporales.push(join(data, '..'))
    const manager = new WorktreeManager(data)
    const inspection = await manager.inspectSource(source)

    expect(inspection.trackedPatchPreview).toContain('GIT binary patch')
    const info = await manager.create({
      threadId: 'b1b1b1b1b1b1b1b1',
      cwd: source,
      title: 'binario exacto',
      trackedChangesConsent: {
        baseCommit: inspection.baseCommit,
        revision: inspection.trackedRevision!,
      },
    })
    await expect(readFile(join(info.path, 'binary.bin'))).resolves.toEqual(expected)
  })

  it('revoca el consentimiento si cambia el patch o HEAD antes de crear la rama', async () => {
    const source = await repo()
    const data = join(await mkdtemp(join(tmpdir(), 'estacion-worktrees-')), 'worktrees')
    temporales.push(join(data, '..'))
    const manager = new WorktreeManager(data)
    await writeFile(join(source, 'tracked.txt'), 'versión consentida\n')
    const inspection = await manager.inspectSource(source)
    const consent = { baseCommit: inspection.baseCommit, revision: inspection.trackedRevision! }

    await expect(
      manager.create({
        threadId: 'c0c0c0c0c0c0c0c0',
        cwd: source,
        title: 'base distinta',
        trackedChangesConsent: { ...consent, baseCommit: 'd'.repeat(40) },
      }),
    ).rejects.toMatchObject({ code: 'WORKTREE_SOURCE_CHANGED' } satisfies Partial<WorktreeError>)

    await writeFile(join(source, 'tracked.txt'), 'versión cambiada después\n')
    await expect(
      manager.create({
        threadId: 'c1c1c1c1c1c1c1c1',
        cwd: source,
        title: 'toctou patch',
        trackedChangesConsent: consent,
      }),
    ).rejects.toMatchObject({ code: 'WORKTREE_SOURCE_CHANGED' } satisfies Partial<WorktreeError>)
    await expect(stat(join(data, 'c1c1c1c1c1c1c1c1'))).rejects.toMatchObject({ code: 'ENOENT' })

    await exec('/usr/bin/git', ['-C', source, 'add', 'tracked.txt'])
    await exec('/usr/bin/git', ['-C', source, 'commit', '-qm', 'HEAD cambió'])
    await expect(
      manager.create({
        threadId: 'c2c2c2c2c2c2c2c2',
        cwd: source,
        title: 'toctou head',
        trackedChangesConsent: consent,
      }),
    ).rejects.toMatchObject({ code: 'WORKTREE_SOURCE_CHANGED' } satisfies Partial<WorktreeError>)
  })

  it('revisa commits, tracked y untracked sin incluir ignored ni mutar index u objetos del repositorio', async () => {
    const source = await repo()
    await writeFile(join(source, 'delete-me.txt'), 'se eliminará\n')
    await symlink('tracked.txt', join(source, 'tracked-link'))
    await exec('/usr/bin/git', ['-C', source, 'add', 'delete-me.txt', 'tracked-link'])
    await exec('/usr/bin/git', ['-C', source, 'commit', '-qm', 'review fixtures'])
    const data = join(await mkdtemp(join(tmpdir(), 'estacion-worktrees-')), 'worktrees')
    temporales.push(join(data, '..'))
    const manager = new WorktreeManager(data)
    const info = await manager.create({
      threadId: 'd1d1d1d1d1d1d1d1',
      cwd: source,
      title: 'review completo',
    })
    await exec('/usr/bin/git', ['-C', info.path, 'config', 'user.name', 'Estacion Test'])
    await exec('/usr/bin/git', ['-C', info.path, 'config', 'user.email', 'test@estacion.invalid'])
    await writeFile(join(info.path, 'tracked.txt'), 'cambio ya committeado\n')
    await exec('/usr/bin/git', ['-C', info.path, 'add', 'tracked.txt'])
    await exec('/usr/bin/git', ['-C', info.path, 'commit', '-qm', 'agent commit'])
    await writeFile(join(info.path, 'tracked.txt'), 'cambio final del agente\n')
    await rm(join(info.path, 'delete-me.txt'))
    await writeFile(join(info.path, 'nuevo.txt'), 'archivo nuevo\n')
    await writeFile(join(info.path, 'secret.env'), 'NO_DEBE_APARECER=1\n')

    const access = await manager.validate(info)
    const indexBefore = await readFile(join(access.gitDir, 'index'))
    const objectsBefore = (await exec('/usr/bin/git', ['-C', source, 'count-objects', '-v'])).stdout
    const review = await manager.review(info)
    const indexAfter = await readFile(join(access.gitDir, 'index'))
    const objectsAfter = (await exec('/usr/bin/git', ['-C', source, 'count-objects', '-v'])).stdout

    expect(review).toMatchObject({
      type: 'worktree-diff',
      id: info.threadId,
      branch: info.branch,
      baseCommit: info.baseCommit,
      truncated: false,
    })
    expect(review.headCommit).not.toBe(info.baseCommit)
    expect(review.patch).toContain('cambio final del agente')
    expect(review.patch).toContain('nuevo.txt')
    expect(review.patch).not.toContain('secret.env')
    expect(indexAfter).toEqual(indexBefore)
    expect(objectsAfter).toBe(objectsBefore)
  })

  it('rechaza filtros clean introducidos después de crear el worktree y no los ejecuta en la revisión', async () => {
    const source = await repo()
    const marker = join(source, '.git', 'review-clean.ran')
    const data = join(await mkdtemp(join(tmpdir(), 'estacion-worktrees-')), 'worktrees')
    temporales.push(join(data, '..'))
    const manager = new WorktreeManager(data)
    const info = await manager.create({
      threadId: 'e1e1e1e1e1e1e1e1',
      cwd: source,
      title: 'review filters',
    })
    await exec('/usr/bin/git', [
      '-C',
      source,
      'config',
      'filter.review-danger.clean',
      `sh -c 'echo ran > "$1"; cat' - ${marker}`,
    ])
    await writeFile(join(info.path, 'tracked.txt'), `${'contenido extenso '.repeat(8_000)}\n`)

    await expect(manager.review(info)).rejects.toMatchObject({
      code: 'INVALID_WORKTREE_BINDING',
    } satisfies Partial<WorktreeError>)
    await expect(readFile(marker, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('rechaza una revisión que excede 64 MiB antes de escribir objetos Git temporales', async () => {
    const source = await repo()
    const data = join(await mkdtemp(join(tmpdir(), 'estacion-worktrees-')), 'worktrees')
    temporales.push(join(data, '..'))
    const manager = new WorktreeManager(data)
    const info = await manager.create({
      threadId: 'f1f1f1f1f1f1f1f1',
      cwd: source,
      title: 'review grande',
    })
    const oversized = join(info.path, 'oversized.bin')
    await writeFile(oversized, '')
    await truncate(oversized, 64 * 1024 * 1024 + 1)

    await expect(manager.review(info)).rejects.toMatchObject({
      code: 'RESOURCE_LIMIT',
      message: expect.stringContaining('67108864 bytes'),
    } satisfies Partial<WorktreeError>)
  })

  it('rechaza ids que podrían escapar de la raíz', async () => {
    const source = await repo()
    const manager = new WorktreeManager(join(source, '..', 'managed'))
    await expect(manager.create({ threadId: '../escape', cwd: source, title: 'x' })).rejects.toMatchObject({
      code: 'INVALID_THREAD_ID',
    } satisfies Partial<WorktreeError>)
  })

  it('rechaza una raíz que sea archivo y un target preexistente sin alterarlos', async () => {
    const source = await repo()
    const parent = await mkdtemp(join(tmpdir(), 'estacion-worktree-invalid-root-'))
    temporales.push(parent)
    const fileRoot = join(parent, 'archivo')
    await writeFile(fileRoot, 'no es directorio')
    await expect(
      new WorktreeManager(fileRoot).create({ threadId: '1212121212121212', cwd: source, title: 'archivo' }),
    ).rejects.toMatchObject({ code: 'UNSAFE_DATA_ROOT' } satisfies Partial<WorktreeError>)
    await expect(readFile(fileRoot, 'utf8')).resolves.toBe('no es directorio')

    const data = join(parent, 'worktrees')
    const existing = join(data, '3434343434343434')
    await mkdir(existing, { recursive: true, mode: 0o700 })
    await writeFile(join(existing, 'marker'), 'preservar')
    await expect(
      new WorktreeManager(data).create({ threadId: '3434343434343434', cwd: source, title: 'existente' }),
    ).rejects.toMatchObject({ code: 'WORKTREE_EXISTS' } satisfies Partial<WorktreeError>)
    await expect(readFile(join(existing, 'marker'), 'utf8')).resolves.toBe('preservar')
  })

  it('no borra una rama preexistente si worktree add falla antes de crear recursos', async () => {
    const source = await repo()
    const data = join(await mkdtemp(join(tmpdir(), 'estacion-worktrees-')), 'worktrees')
    temporales.push(join(data, '..'))
    const threadId = '5656565656565656'
    const branch = `estacion/${threadId}-colision`
    await exec('/usr/bin/git', ['-C', source, 'branch', branch])

    await expect(new WorktreeManager(data).create({ threadId, cwd: source, title: 'colision' })).rejects.toMatchObject({
      code: 'GIT_FAILED',
    } satisfies Partial<WorktreeError>)
    await expect(exec('/usr/bin/git', ['-C', source, 'branch', '--list', branch])).resolves.toMatchObject({
      stdout: expect.stringContaining(branch),
    })
    await expect(stat(join(data, threadId))).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('rechaza nombres de filtros Git que no se pueden neutralizar con -c', async () => {
    const source = await repo()
    await writeFile(
      join(source, '.git', 'config'),
      `${await readFile(join(source, '.git', 'config'), 'utf8')}\n[filter "danger/slash"]\n\tclean = cat\n`,
    )
    const data = join(await mkdtemp(join(tmpdir(), 'estacion-worktrees-')), 'worktrees')
    temporales.push(join(data, '..'))

    await expect(new WorktreeManager(data).probe(source)).rejects.toMatchObject({
      code: 'UNSAFE_DATA_ROOT',
      message: expect.stringContaining('filtro Git no segura'),
    } satisfies Partial<WorktreeError>)
  })

  it('rechaza una raíz simbólica sin cambiar permisos del objetivo', async () => {
    const source = await repo()
    const parent = await mkdtemp(join(tmpdir(), 'estacion-worktree-root-link-'))
    temporales.push(parent)
    const target = join(parent, 'target')
    const linked = join(parent, 'linked')
    await mkdir(target, { mode: 0o755 })
    await symlink(target, linked)

    await expect(
      new WorktreeManager(linked).create({
        threadId: '76543210fedcba98',
        cwd: source,
        title: 'Symlink',
      }),
    ).rejects.toMatchObject({ code: 'UNSAFE_DATA_ROOT' } satisfies Partial<WorktreeError>)
    expect((await stat(target)).mode & 0o777).toBe(0o755)
  })

  it('rechaza directorios sin repositorio y repositorios sin commits', async () => {
    const plain = await mkdtemp(join(tmpdir(), 'estacion-plain-'))
    temporales.push(plain)
    const data = join(plain, 'managed')
    const manager = new WorktreeManager(data)
    await expect(manager.probe(plain)).rejects.toMatchObject({
      code: 'NOT_A_GIT_REPOSITORY',
    } satisfies Partial<WorktreeError>)

    const unborn = await mkdtemp(join(tmpdir(), 'estacion-unborn-'))
    temporales.push(unborn)
    await mkdir(join(unborn, 'nested'))
    await exec('git', ['init', '-q', unborn])
    await expect(manager.probe(join(unborn, 'nested'))).rejects.toMatchObject({
      code: 'WORKTREE_EMPTY_REPOSITORY',
    } satisfies Partial<WorktreeError>)
  })

  it('inicializa Git solo por petición explícita, preserva archivos y no inventa commit ni identidad', async () => {
    const plainCreated = await mkdtemp(join(tmpdir(), 'estacion-source-init-'))
    temporales.push(plainCreated)
    const plain = await realpath(plainCreated)
    const existing = join(plain, 'existing.bin')
    const contents = Buffer.from([0x00, 0xff, 0x41, 0x80])
    await writeFile(existing, contents)
    const manager = new WorktreeManager(join(plain, '..', 'managed-init'))

    await expect(manager.initializeSource(plain)).rejects.toMatchObject({
      code: 'WORKTREE_EMPTY_REPOSITORY',
      message: expect.stringContaining('primer commit'),
    } satisfies Partial<WorktreeError>)

    await expect(readFile(existing)).resolves.toEqual(contents)
    expect((await stat(join(plain, '.git'))).isDirectory()).toBe(true)
    await expect(exec('/usr/bin/git', ['-C', plain, 'rev-list', '--all', '--count'])).resolves.toMatchObject({
      stdout: '0\n',
    })
    await expect(exec('/usr/bin/git', ['-C', plain, 'config', '--local', '--get', 'user.name'])).rejects.toBeDefined()
    await expect(exec('/usr/bin/git', ['-C', plain, 'config', '--local', '--get', 'user.email'])).rejects.toBeDefined()
    await expect(manager.inspectSource(plain)).rejects.toMatchObject({
      code: 'WORKTREE_EMPTY_REPOSITORY',
    } satisfies Partial<WorktreeError>)
  })

  it('inicializa también un directorio vacío sin convertirlo en un commit implícito', async () => {
    const created = await mkdtemp(join(tmpdir(), 'estacion-empty-source-init-'))
    temporales.push(created)
    const empty = await realpath(created)
    const manager = new WorktreeManager(join(empty, '..', 'managed-empty-init'))

    await expect(manager.initializeSource(empty)).rejects.toMatchObject({
      code: 'WORKTREE_EMPTY_REPOSITORY',
    } satisfies Partial<WorktreeError>)
    await expect(exec('/usr/bin/git', ['-C', empty, 'rev-list', '--all', '--count'])).resolves.toMatchObject({
      stdout: '0\n',
    })
  })

  it('rechaza inicializar dentro de otro repo o sobre un directorio que contiene repos anidados', async () => {
    const parentRepository = await realpath(await repo())
    const nestedTarget = join(parentRepository, 'nested-target')
    await mkdir(nestedTarget)
    const manager = new WorktreeManager(join(parentRepository, '..', 'managed-init-conflicts'))
    await expect(manager.initializeSource(nestedTarget)).rejects.toMatchObject({
      code: 'WORKTREE_INIT_CONFLICT',
      message: expect.stringContaining('dentro de otro repositorio'),
    } satisfies Partial<WorktreeError>)
    await expect(stat(join(nestedTarget, '.git'))).rejects.toMatchObject({ code: 'ENOENT' })

    const containerCreated = await mkdtemp(join(tmpdir(), 'estacion-source-container-'))
    temporales.push(containerCreated)
    const container = await realpath(containerCreated)
    const nestedRepository = join(container, 'vendor', 'nested-repository')
    await mkdir(join(container, 'vendor'))
    await exec('/usr/bin/git', ['init', '-q', nestedRepository])
    await expect(manager.initializeSource(container)).rejects.toMatchObject({
      code: 'WORKTREE_INIT_CONFLICT',
      message: expect.stringContaining('otro repositorio'),
    } satisfies Partial<WorktreeError>)
    await expect(stat(join(container, '.git'))).rejects.toMatchObject({ code: 'ENOENT' })

    const bareContainerCreated = await mkdtemp(join(tmpdir(), 'estacion-source-bare-container-'))
    temporales.push(bareContainerCreated)
    const bareContainer = await realpath(bareContainerCreated)
    await exec('/usr/bin/git', ['init', '--bare', '-q', join(bareContainer, 'vendor.git')])
    await expect(manager.initializeSource(bareContainer)).rejects.toMatchObject({
      code: 'WORKTREE_INIT_CONFLICT',
      message: expect.stringContaining('bare'),
    } satisfies Partial<WorktreeError>)
  })

  it('rechaza rutas no canónicas y detecta sustitución TOCTOU antes de git init', async () => {
    const parentCreated = await mkdtemp(join(tmpdir(), 'estacion-source-toctou-'))
    temporales.push(parentCreated)
    const parent = await realpath(parentCreated)
    const source = join(parent, 'source')
    const moved = join(parent, 'source-before-swap')
    await mkdir(source)
    const alias = join(parent, 'source-alias')
    await symlink(source, alias)

    await expect(new WorktreeManager(join(parent, 'managed-alias')).initializeSource(alias)).rejects.toMatchObject({
      code: 'WORKTREE_INIT_CONFLICT',
      message: expect.stringContaining('symlink'),
    } satisfies Partial<WorktreeError>)

    const manager = new WorktreeManager(
      join(parent, 'managed-toctou'),
      {},
      {
        beforeSourceInitRevalidation: async () => {
          await rename(source, moved)
          await mkdir(source)
        },
      },
    )
    await expect(manager.initializeSource(source)).rejects.toMatchObject({
      code: 'WORKTREE_SOURCE_CHANGED',
    } satisfies Partial<WorktreeError>)
    await expect(stat(join(source, '.git'))).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(stat(join(moved, '.git'))).rejects.toMatchObject({ code: 'ENOENT' })

    const sourceAtSpawn = join(parent, 'source-at-spawn')
    const movedAtSpawn = join(parent, 'source-at-spawn-original')
    const replacement = join(parent, 'replacement')
    await Promise.all([mkdir(sourceAtSpawn), mkdir(replacement)])
    const spawnRace = new WorktreeManager(
      join(parent, 'managed-spawn-race'),
      {},
      {
        beforeSourceInitSpawn: async () => {
          await rename(sourceAtSpawn, movedAtSpawn)
          await symlink(replacement, sourceAtSpawn)
        },
      },
    )

    await expect(spawnRace.initializeSource(sourceAtSpawn)).rejects.toMatchObject({
      code: 'WORKTREE_SOURCE_CHANGED',
    } satisfies Partial<WorktreeError>)
    await expect(stat(join(movedAtSpawn, '.git'))).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(stat(join(replacement, '.git'))).rejects.toMatchObject({ code: 'ENOENT' })

    const sourceWithConflict = join(parent, 'source-with-conflict')
    await mkdir(sourceWithConflict)
    const markerRace = new WorktreeManager(
      join(parent, 'managed-marker-race'),
      {},
      { beforeSourceInitSpawn: () => mkdir(join(sourceWithConflict, '.git')) },
    )
    await expect(markerRace.initializeSource(sourceWithConflict)).rejects.toMatchObject({
      code: 'WORKTREE_INIT_CONFLICT',
      message: expect.stringContaining('otro proceso creó .git'),
    } satisfies Partial<WorktreeError>)
    await expect(readdir(join(sourceWithConflict, '.git'))).resolves.toEqual([])

    const disappearing = join(parent, 'source-disappearing')
    const disappeared = join(parent, 'source-disappeared')
    await mkdir(disappearing)
    const disappearanceRace = new WorktreeManager(
      join(parent, 'managed-disappearance-race'),
      {},
      { beforeSourceInitSpawn: () => rename(disappearing, disappeared) },
    )
    await expect(disappearanceRace.initializeSource(disappearing)).rejects.toMatchObject({
      code: 'WORKTREE_SOURCE_CHANGED',
    } satisfies Partial<WorktreeError>)
    await expect(stat(join(disappeared, '.git'))).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('falla cerrado si la búsqueda de repositorios anidados excede su profundidad', async () => {
    const created = await mkdtemp(join(tmpdir(), 'estacion-source-depth-'))
    temporales.push(created)
    const source = await realpath(created)
    let cursor = source
    for (let depth = 0; depth < 130; depth++) {
      cursor = join(cursor, 'd')
      await mkdir(cursor)
    }

    await expect(
      new WorktreeManager(join(source, '..', 'managed-depth')).initializeSource(source),
    ).rejects.toMatchObject({
      code: 'RESOURCE_LIMIT',
      message: expect.stringContaining('niveles'),
    } satisfies Partial<WorktreeError>)
    await expect(stat(join(source, '.git'))).rejects.toMatchObject({ code: 'ENOENT' })
  })
})
