import { mkdtemp, mkdir, symlink, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import type { PreToolUseHookInput } from '@anthropic-ai/claude-agent-sdk'
import { buildAgentEnvironment, evaluatePreToolUse, sandboxFor } from '../src/execution-policy.js'

function hook(tool_name: string, tool_input: unknown): PreToolUseHookInput {
  return {
    hook_event_name: 'PreToolUse',
    tool_name,
    tool_input,
    tool_use_id: 'tu-1',
    session_id: 's-1',
    transcript_path: '/tmp/transcript',
    cwd: '',
    permission_mode: 'default',
  }
}

const DENEGADA = { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny' } }
const CONSULTADA = { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'ask' } }

describe('execution policy', () => {
  it('managed-safe solo hereda variables operativas y usa PATH/SHELL controlados', async () => {
    const injected = await mkdtemp(join(tmpdir(), 'estacion-path-inyectado-'))
    const env = buildAgentEnvironment(
      'managed-safe',
      {
        HOME: '/Users/me',
        PATH: `${injected}:/bin`,
        SHELL: `${injected}/zsh`,
        LANG: 'es_CO.UTF-8',
        AWS_SECRET_ACCESS_KEY: 'secret',
        GITHUB_TOKEN: 'secret',
        RANDOM_APP_SECRET: 'secret',
        CLAUDE_CODE_PARENT: 'bad',
        ELECTRON_RUN_AS_NODE: '1',
        LC_TIME: 'es_CO.UTF-8',
        UNDEFINED_VALUE: undefined,
      },
      { ESTACION_AGENT_TRACE: '1', ZDOTDIR: '/unsafe' },
    )
    expect(env).toMatchObject({
      HOME: '/Users/me',
      LANG: 'es_CO.UTF-8',
      SHELL: '/bin/zsh',
      ESTACION_AGENT_TRACE: '1',
      LC_TIME: 'es_CO.UTF-8',
    })
    expect(env.PATH).toContain('/usr/bin')
    expect(env.PATH).not.toContain(injected)
  })

  it('native-compat hereda el entorno salvo marcadores que rompen el runtime', () => {
    const env = buildAgentEnvironment('native-compat', {
      HOME: '/Users/me',
      CUSTOM: 'yes',
      ELECTRON_RUN_AS_NODE: '1',
      CLAUDE_CODE_PARENT: 'bad',
      OMIT: undefined,
    })
    expect(env.CUSTOM).toBe('yes')
    expect(env.ELECTRON_RUN_AS_NODE).toBeUndefined()
    expect(env.CLAUDE_CODE_PARENT).toBeUndefined()
  })

  it('el sandbox falla cerrado, limita red/escritura y oculta credenciales', () => {
    const sandbox = sandboxFor('/repo/worktree', {
      readOnlyRoots: ['/repo/.git'],
      writeRoots: ['/repo/.git/worktrees/thread'],
    })
    expect(sandbox).toMatchObject({
      enabled: true,
      failIfUnavailable: true,
      allowUnsandboxedCommands: false,
      network: { allowedDomains: [], strictAllowlist: true },
      filesystem: {
        allowRead: expect.arrayContaining([
          '/repo/worktree',
          '/repo/.git',
          '/repo/.git/worktrees/thread',
          '/usr/bin',
          '/usr/lib',
          '/System/Library',
        ]),
        allowWrite: ['/repo/worktree', '/repo/.git/worktrees/thread'],
        allowManagedReadPathsOnly: true,
        denyRead: ['/'],
      },
    })
    expect(sandbox.credentials.envVars.some((v) => v.name === 'GITHUB_TOKEN' && v.mode === 'deny')).toBe(true)

    expect(sandboxFor('/repo/worktree')).toMatchObject({
      filesystem: { allowWrite: ['/repo/worktree'] },
    })
  })

  it('pide aprobación para una herramienta dentro del workspace', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'estacion-policy-'))
    await writeFile(join(cwd, 'a.ts'), 'x')
    const result = await evaluatePreToolUse(cwd, hook('Read', { file_path: 'a.ts' }))
    expect(result).toMatchObject({
      hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'ask' },
    })
  })

  it('deniega rutas absolutas, relativas y symlinks que escapan', async () => {
    const base = await mkdtemp(join(tmpdir(), 'estacion-policy-'))
    const cwd = join(base, 'worktree')
    const outside = join(base, 'outside')
    await mkdir(cwd)
    await mkdir(outside)
    await writeFile(join(outside, 'secret'), 'secret')
    await symlink(outside, join(cwd, 'escape'))

    for (const path of [join(outside, 'secret'), '../outside/secret', 'escape/secret']) {
      const result = await evaluatePreToolUse(cwd, hook('Read', { file_path: path }))
      expect(result).toMatchObject({
        hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny' },
      })
    }
  })

  it('permite pedir aprobación para rutas nuevas internas y no interpreta inputs de tools desconocidas', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'estacion-policy-new-path-'))

    await expect(
      evaluatePreToolUse(cwd, hook('Write', { file_path: 'new/deep/file.ts', ignored: 42 })),
    ).resolves.toMatchObject({
      hookSpecificOutput: { permissionDecision: 'ask' },
    })
    await expect(evaluatePreToolUse(cwd, hook('McpUnknown', { path: '/etc/passwd' }))).resolves.toMatchObject({
      hookSpecificOutput: { permissionDecision: 'ask' },
    })
    await expect(evaluatePreToolUse(cwd, hook('Read', null))).resolves.toMatchObject({
      hookSpecificOutput: { permissionDecision: 'ask' },
    })
  })

  it('propaga errores de filesystem distintos de ENOENT para no aprobar una ruta ambigua', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'estacion-policy-not-directory-'))
    await writeFile(join(cwd, 'file'), 'not a directory')

    await expect(evaluatePreToolUse(cwd, hook('Read', { file_path: 'file/child' }))).rejects.toMatchObject({
      code: 'ENOTDIR',
    })
  })

  it('deniega rutas con ~ y con espacios que el CLI expande antes de abrir el archivo', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'estacion-policy-home-'))
    for (const path of ['~', '~/.ssh/id_rsa', ' ~/.zshrc', ' /etc/passwd']) {
      await expect(evaluatePreToolUse(cwd, hook('Read', { file_path: path }))).resolves.toMatchObject(DENEGADA)
    }
    // Si el workspace vive bajo el home, `~/...` sigue sirviendo para nombrarlo.
    await expect(evaluatePreToolUse(homedir(), hook('Read', { file_path: '~/x' }))).resolves.toMatchObject(CONSULTADA)
    await expect(evaluatePreToolUse(cwd, hook('Read', { file_path: '~nota.md' }))).resolves.toMatchObject(CONSULTADA)
  })

  it('revisa el patrón de Glob además de su directorio', async () => {
    const base = await mkdtemp(join(tmpdir(), 'estacion-policy-glob-'))
    const cwd = join(base, 'worktree')
    await mkdir(join(cwd, 'src'), { recursive: true })
    await mkdir(join(base, 'outside'))
    await symlink(join(base, 'outside'), join(cwd, 'escape'))

    for (const input of [
      { pattern: '/etc/**' },
      { pattern: '~/.ssh/*' },
      { pattern: '../outside/*' },
      { pattern: 'src/*/../../../outside/*' },
      { pattern: '{..,src}/*' },
      { pattern: '{/etc,src}/*' },
      { pattern: 'escape/*' },
      { pattern: '../../outside/*', path: 'src' },
      { pattern: '*', path: '~' },
    ]) {
      await expect(evaluatePreToolUse(cwd, hook('Glob', input))).resolves.toMatchObject(DENEGADA)
    }
    for (const input of [
      { pattern: '**/*.ts' },
      { pattern: 'src/{a,b}/*.ts' },
      { pattern: join(cwd, 'src/*') },
      { pattern: '../*', path: 'src' },
    ]) {
      await expect(evaluatePreToolUse(cwd, hook('Glob', input))).resolves.toMatchObject(CONSULTADA)
    }
  })

  it('no confunde la expresión regular de Grep con una ruta, pero sí revisa su path', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'estacion-policy-grep-'))
    await expect(evaluatePreToolUse(cwd, hook('Grep', { pattern: '/etc/../x', glob: '*.ts' }))).resolves.toMatchObject(
      CONSULTADA,
    )
    await expect(evaluatePreToolUse(cwd, hook('Grep', { pattern: 'x', path: '~/.aws' }))).resolves.toMatchObject(
      DENEGADA,
    )
  })

  it('sigue symlinks colgantes hasta su destino y corta los ciclos', async () => {
    const base = await mkdtemp(join(tmpdir(), 'estacion-policy-dangling-'))
    const cwd = join(base, 'worktree')
    await mkdir(cwd)
    await symlink(join(base, 'todavia-no-existe'), join(cwd, 'afuera'))
    await symlink('../tampoco', join(cwd, 'relativo'))
    await symlink('afuera', join(cwd, 'cadena'))
    await symlink('nuevo.txt', join(cwd, 'adentro'))
    await symlink('ciclo', join(cwd, 'ciclo'))

    for (const path of ['afuera', 'afuera/hijo', 'relativo', 'cadena']) {
      await expect(evaluatePreToolUse(cwd, hook('Write', { file_path: path }))).resolves.toMatchObject(DENEGADA)
    }
    await expect(evaluatePreToolUse(cwd, hook('Write', { file_path: 'adentro' }))).resolves.toMatchObject(CONSULTADA)
    await expect(evaluatePreToolUse(cwd, hook('Write', { file_path: 'ciclo' }))).rejects.toThrow(/symlinks/)
  })

  it('resuelve las rutas relativas contra el directorio vivo de la sesión', async () => {
    const base = await mkdtemp(join(tmpdir(), 'estacion-policy-cwd-'))
    const cwd = join(base, 'worktree')
    await mkdir(join(cwd, 'sub'), { recursive: true })
    await symlink(base, join(cwd, 'sub', 'enlace'))

    await expect(
      evaluatePreToolUse(cwd, { ...hook('Read', { file_path: 'enlace/secreto' }), cwd: join(cwd, 'sub') }),
    ).resolves.toMatchObject(DENEGADA)
  })

  it('no deja escribir en .git, pero sí leerlo', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'estacion-policy-git-'))
    for (const path of ['.git', '.git/hooks/pre-commit', '.GIT/config', 'vendor/lib/.git/config']) {
      await expect(evaluatePreToolUse(cwd, hook('Write', { file_path: path }))).resolves.toMatchObject(DENEGADA)
    }
    await expect(evaluatePreToolUse(cwd, hook('Read', { file_path: '.git' }))).resolves.toMatchObject(CONSULTADA)
    await expect(evaluatePreToolUse(cwd, hook('Write', { file_path: '.gitignore' }))).resolves.toMatchObject(CONSULTADA)
  })

  it('el sandbox protege los archivos del gitDir que deciden qué código ejecuta Git', () => {
    const gitDir = '/repo/.git/worktrees/thread'
    const { filesystem } = sandboxFor('/repo/worktree', {
      readOnlyRoots: ['/repo/.git'],
      writeRoots: [gitDir, '/tmp/turno'],
    })
    expect(filesystem.allowWrite).toContain(gitDir)
    expect(filesystem.denyWrite).toEqual(
      expect.arrayContaining([
        '/repo/worktree/.git',
        ...['commondir', 'gitdir', 'config', 'config.worktree', 'hooks'].map((name) => join(gitDir, name)),
      ]),
    )
    // Index y locks siguen disponibles; el TMPDIR no es metadata de Git.
    expect(filesystem.denyWrite).not.toContain(join(gitDir, 'index'))
    expect(filesystem.denyWrite.some((path) => path.startsWith('/tmp/turno'))).toBe(false)
  })
})
