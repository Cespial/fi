import { spawn } from 'node:child_process'
import { lstat, mkdir, mkdtemp, readdir, readFile, symlink, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { beforeEach, expect, test, vi } from 'vitest'
import { escribirArchivosDeSenal, rutaDeFiBucle } from '../src/senales-archivos.js'

const ID = '0123456789abcdef'
const TOKEN = 'ab'.repeat(16)
const REF = '4f5a1f0e-3c5e-4a0b-9d0f-0123456789ab'

let dir: string
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "fi d'archivos-"))
  vi.spyOn(console, 'warn').mockImplementation(() => undefined)
})

const modo = async (path: string) => (await lstat(path)).mode & 0o777

interface Corrida {
  codigo: number | null
  salida: string
}

/** Corre una línea con `sh -c`, como Claude corre sus hooks. `stdin: null` lo deja abierto y mudo. */
function correr(linea: string, env: Record<string, string>, stdin: string | null = ''): Promise<Corrida> {
  return new Promise((resolve) => {
    const hijo = spawn('/bin/sh', ['-c', linea], { env: { PATH: '/usr/bin:/bin', ...env } })
    let salida = ''
    hijo.stdout.on('data', (trozo: Buffer) => (salida += trozo.toString()))
    hijo.stderr.on('data', (trozo: Buffer) => (salida += trozo.toString()))
    hijo.stdin.on('error', () => undefined)
    if (stdin !== null) hijo.stdin.end(stdin)
    hijo.once('close', (codigo) => {
      hijo.stdin.destroy()
      resolve({ codigo, salida })
    })
  })
}

/** El comando que Claude ejecutaría para cada hook, leído del JSON generado. */
async function comandos(): Promise<Map<string, string>> {
  const { hooks } = JSON.parse(await readFile(join(dir, 'senales', 'claude-settings.json'), 'utf8')) as {
    hooks: Record<string, Array<{ matcher?: string; hooks: Array<{ command: string }> }>>
  }
  return new Map(
    Object.entries(hooks).flatMap(([hook, entradas]) =>
      entradas.map(({ matcher, hooks: [primero] }) => [
        matcher === undefined ? hook : `${hook}:${matcher}`,
        primero!.command,
      ]),
    ),
  )
}

test('escribe hooks y script con permisos cerrados y sin restos', async () => {
  const entorno = await escribirArchivosDeSenal(dir)
  expect(entorno.FI_CLAUDE_SETTINGS).toBe(join(dir, 'senales', 'claude-settings.json'))
  expect(await modo(join(dir, 'senales'))).toBe(0o700)
  expect(await modo(join(dir, 'senales', 'fi-senal'))).toBe(0o755)
  expect(await modo(join(dir, 'senales', 'claude-settings.json'))).toBe(0o600)
  expect((await readdir(join(dir, 'senales'))).sort()).toEqual([
    'claude-settings-claro.json',
    'claude-settings.json',
    'fi-senal',
  ])
  const tema = async (archivo: string) =>
    (JSON.parse(await readFile(join(dir, 'senales', archivo), 'utf8')) as { theme: string }).theme
  expect([await tema('claude-settings.json'), await tema('claude-settings-claro.json')]).toEqual(['dark', 'light'])

  const eventos = [...(await comandos())].map(([hook, comando]) => [hook, comando.split(' ').at(-1)])
  expect(Object.fromEntries(eventos)).toEqual({
    SessionStart: 'inicio',
    UserPromptSubmit: 'prompt',
    'Notification:permission_prompt': 'permiso',
    'Notification:elicitation_dialog': 'pregunta',
    'Notification:idle_prompt': 'inactivo',
    Stop: 'fin',
    StopFailure: 'fallo',
    SessionEnd: 'salida',
  })
})

test('los hooks escriben su línea en el socket, callados y con éxito', async () => {
  await escribirArchivosDeSenal(dir)
  const lineas: string[] = []
  const servidor = createServer((socket) => {
    let texto = ''
    socket.on('error', () => undefined)
    socket.on('data', (trozo: Buffer) => {
      texto += trozo.toString()
      if (!texto.endsWith('\n')) return
      lineas.push(texto)
      socket.destroy()
    })
  })
  const socket = join(dir, 's.sock')
  await new Promise<void>((resolve) => servidor.listen(socket, resolve))
  try {
    const env = { FI_SENAL_SOCK: socket, FI_SENAL_TOKEN: TOKEN, ESTACION_SESSION: ID }
    const hooks = await comandos()
    const entrada = JSON.stringify({ cwd: '/ñ', session_id: REF, source: 'startup' })
    const callado = { codigo: 0, salida: '' }
    const larga = `/cuentas/año ${'x'.repeat(80)}`
    expect(await correr(hooks.get('SessionStart')!, { ...env, CLAUDE_CONFIG_DIR: larga }, entrada)).toEqual(callado)
    expect(await correr(hooks.get('SessionStart')!, env, 'esto no es JSON')).toEqual(callado)
    expect(await correr(hooks.get('SessionEnd')!, { ...env, CLAUDE_CONFIG_DIR: larga }, entrada)).toEqual(callado)
    // Con stdin abierto y mudo termina igual: no lo lee.
    expect(await correr(hooks.get('Stop')!, env, null)).toEqual(callado)
    expect(lineas).toEqual([
      `1 ${ID} ${TOKEN} inicio ${REF} ${Buffer.from(larga).toString('hex')}\n`,
      `1 ${ID} ${TOKEN} inicio - -\n`,
      `1 ${ID} ${TOKEN} salida ${REF} -\n`,
      `1 ${ID} ${TOKEN} fin - -\n`,
    ])
  } finally {
    await new Promise((resolve) => servidor.close(resolve))
  }
})

test('fuera de fi, o con el daemon muerto, el hook no estorba', async () => {
  await escribirArchivosDeSenal(dir)
  const fin = (await comandos()).get('Stop')!
  expect(await correr(fin, {})).toEqual({ codigo: 0, salida: '' })
  const env = { FI_SENAL_SOCK: join(dir, 'nadie.sock'), FI_SENAL_TOKEN: TOKEN, ESTACION_SESSION: ID }
  expect(await correr(fin, env)).toEqual({ codigo: 0, salida: '' })
})

test('reemplaza un enlace plantado sin escribir en su destino', async () => {
  const ajeno = join(dir, 'ajeno')
  await writeFile(ajeno, 'intacto')
  await mkdir(join(dir, 'senales'))
  await symlink(ajeno, join(dir, 'senales', 'fi-senal'))
  await escribirArchivosDeSenal(dir)
  expect(await readFile(ajeno, 'utf8')).toBe('intacto')
  expect((await lstat(join(dir, 'senales', 'fi-senal'))).isFile()).toBe(true)
})

test('una carpeta enlazada o un destino imposible dejan a Claude sin hooks, sin lanzar', async () => {
  const fuera = await mkdtemp(join(tmpdir(), 'fi-fuera-'))
  await symlink(fuera, join(dir, 'senales'))
  expect((await escribirArchivosDeSenal(dir)).FI_CLAUDE_SETTINGS).toBe('{}')
  expect(await readdir(fuera)).toEqual([])

  const otro = await mkdtemp(join(tmpdir(), 'fi-otro-'))
  await mkdir(join(otro, 'senales', 'claude-settings.json'), { recursive: true })
  expect((await escribirArchivosDeSenal(otro)).FI_CLAUDE_SETTINGS).toBe('{}')
  expect((await readdir(join(otro, 'senales'))).sort()).toEqual(['claude-settings.json', 'fi-senal'])
})

test('FI_BUCLE lanza fi-bucle.mjs con sus argumentos, y si falta lo explica', async () => {
  const entrada = join(dir, 'fi-bucle.mjs')
  const sinConstruir = await escribirArchivosDeSenal(dir, entrada)
  expect(await correr('"$FI_BUCLE" gobia/verde 2>&1', { FI_BUCLE: sinConstruir.FI_BUCLE! })).toEqual({
    codigo: 2,
    salida: 'fi-bucle: falta en esta instalación de fi; vuelve a instalarla.\n',
  })

  await writeFile(entrada, 'console.log(process.env.ELECTRON_RUN_AS_NODE, ...process.argv.slice(2))')
  const { FI_BUCLE } = await escribirArchivosDeSenal(dir, entrada)
  expect(FI_BUCLE).toBe(join(dir, 'bin', 'fi-bucle'))
  expect(await modo(FI_BUCLE!)).toBe(0o755)
  expect(await modo(join(dir, 'bin'))).toBe(0o700)
  expect(await correr('"$FI_BUCLE" gobia/verde "a b"', { FI_BUCLE: FI_BUCLE! })).toEqual({
    codigo: 0,
    salida: '1 gobia/verde a b\n',
  })
})

test('fi-bucle.mjs se busca junto a los demás binarios del daemon', () => {
  expect(rutaDeFiBucle()).toMatch(/packages\/daemon\/dist\/fi-bucle\.mjs$/)
})
