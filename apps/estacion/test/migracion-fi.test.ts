import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { createServer } from 'node:net'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { prepareManagedClaudeConfig } from '../../../packages/daemon/src/claude-home.js'
import { prepareManagedCodexHome } from '../../../packages/daemon/src/codex-home.js'
import { migrarConfig, prepararDatosDeUsuario } from '../src/main/migracion-fi.js'

let raiz: string
let aviso: ReturnType<typeof vi.spyOn>

beforeEach(() => {
  // `/tmp` y no `tmpdir()`: la ruta de un socket Unix no admite más de 104 bytes.
  raiz = realpathSync(mkdtempSync('/tmp/fi-migracion-'))
  aviso = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
})
afterEach(() => {
  aviso.mockRestore()
  rmSync(raiz, { recursive: true, force: true })
})

function escribir(relativa: string, contenido: string, modo = 0o644): string {
  const ruta = join(raiz, relativa)
  mkdirSync(dirname(ruta), { recursive: true })
  writeFileSync(ruta, contenido, { mode: modo })
  return ruta
}
const leer = (relativa: string) => readFileSync(join(raiz, relativa), 'utf8')
const modo = (relativa: string) => statSync(join(raiz, relativa)).mode & 0o777

describe('configuración', () => {
  it('instalación nueva: no crea nada', async () => {
    await migrarConfig(raiz)
    expect(readdirSync(raiz)).toEqual([])
    expect(aviso).not.toHaveBeenCalled()
  })

  it('solo vieja: la copia con permisos privados y deja la original', async () => {
    escribir('.estacion/config.json', '{"fontSize":17}')
    await migrarConfig(raiz)
    expect(leer('.fi/config.json')).toBe('{"fontSize":17}')
    expect(leer('.estacion/config.json')).toBe('{"fontSize":17}')
    expect([modo('.fi'), modo('.fi/config.json')]).toEqual([0o700, 0o600])
    expect(readdirSync(join(raiz, '.fi'))).toEqual(['config.json'])
  })

  it('ambas: manda la nueva', async () => {
    escribir('.estacion/config.json', 'vieja')
    escribir('.fi/config.json', 'nueva')
    await migrarConfig(raiz)
    expect(leer('.fi/config.json')).toBe('nueva')
  })

  it('vieja ilegible: avisa, no lanza y no deja restos', async () => {
    chmodSync(escribir('.estacion/config.json', 'vieja'), 0o000)
    await migrarConfig(raiz)
    expect(aviso).toHaveBeenCalledOnce()
    expect(readdirSync(join(raiz, '.fi'))).toEqual([])
  })

  it('no sigue enlaces ni copia lo que no es un archivo', async () => {
    const ajeno = escribir('ajeno', 'secreto')
    mkdirSync(join(raiz, '.estacion'))
    symlinkSync(ajeno, join(raiz, '.estacion/config.json'))
    await migrarConfig(raiz)
    rmSync(join(raiz, '.estacion/config.json'))
    mkdirSync(join(raiz, '.estacion/config.json'))
    await migrarConfig(raiz)
    expect(aviso).toHaveBeenCalledTimes(2)
    expect(existsSync(join(raiz, '.fi/config.json'))).toBe(false)
  })
})

describe('carpeta de datos de Electron', () => {
  const VIEJA = '@estacion/app'

  function poblar(): void {
    escribir(`${VIEJA}/Local Storage/leveldb/000003.log`, 'preferencias')
    escribir(`${VIEJA}/Local Storage/leveldb/LOCK`, '')
    escribir(`${VIEJA}/chats/chats.sqlite3`, 'base')
    escribir(`${VIEJA}/chats/chats.sqlite3-wal`, 'wal')
    escribir(`${VIEJA}/runtimes/claude/projects/a.jsonl`, 'sesión')
    escribir(`${VIEJA}/zdot/.zsh_history`, 'ls')
    for (const descartado of [
      'zdot/.zshrc',
      'runtimes/tmp/x',
      'Cache/x',
      'Code Cache/x',
      'GPUCache/x',
      'SingletonLock',
      'installation-token-v1',
      'daemon-v3.sock.lock',
      'logs/daemon.log',
    ]) {
      escribir(`${VIEJA}/${descartado}`, 'x')
    }
  }

  it('instalación nueva: apunta a fi sin crearla', async () => {
    expect(await prepararDatosDeUsuario(raiz)).toBe(join(raiz, 'fi'))
    expect(readdirSync(raiz)).toEqual([])
  })

  it('solo vieja: copia lo que conserva estado, sin cachés ni bloqueos', async () => {
    poblar()
    const antes = readdirSync(join(raiz, VIEJA), { recursive: true })
    expect(await prepararDatosDeUsuario(raiz)).toBe(join(raiz, 'fi'))

    expect(readdirSync(join(raiz, 'fi'), { recursive: true }).sort()).toEqual([
      'Local Storage',
      'Local Storage/leveldb',
      'Local Storage/leveldb/000003.log',
      'chats',
      'chats/chats.sqlite3',
      'chats/chats.sqlite3-wal',
      'runtimes',
      'runtimes/claude',
      'runtimes/claude/projects',
      'runtimes/claude/projects/a.jsonl',
      'zdot',
      'zdot/.zsh_history',
    ])
    expect(leer('fi/Local Storage/leveldb/000003.log')).toBe('preferencias')
    expect([modo('fi'), modo('fi/chats'), modo('fi/chats/chats.sqlite3')]).toEqual([0o700, 0o700, 0o600])
    expect(readdirSync(join(raiz, VIEJA), { recursive: true })).toEqual(antes)
    expect(readdirSync(raiz).sort()).toEqual(['@estacion', 'fi'])
    expect(aviso).not.toHaveBeenCalled()
  })

  it('no copia credenciales, a ningún nivel, y el daemon las rehace desde su origen', async () => {
    poblar()
    escribir(`${VIEJA}/runtimes/codex/sessions/s.jsonl`, 'sesión')
    const credenciales = ['auth.json', '.credentials.json', '.auth-12-ab.tmp', '.credentials-12-ab.tmp']
    for (const carpeta of ['codex', 'claude', 'codex/sessions/2026', 'claude/projects/x']) {
      for (const nombre of credenciales) escribir(`${VIEJA}/runtimes/${carpeta}/${nombre}`, 'SECRETO-VIEJO')
    }
    await prepararDatosDeUsuario(raiz)
    const copiado = readdirSync(join(raiz, 'fi'), { recursive: true, encoding: 'utf8' })
    expect(copiado.filter((ruta) => credenciales.some((nombre) => ruta.endsWith(nombre)))).toEqual([])
    // Lo viejo no se borra: eso lo decide su dueño.
    expect(leer(`${VIEJA}/runtimes/codex/auth.json`)).toBe('SECRETO-VIEJO')

    escribir('.codex/auth.json', 'actual-codex', 0o600)
    escribir('.claude/.credentials.json', 'actual-claude', 0o600)
    await prepareManagedCodexHome(join(raiz, 'fi/runtimes/codex'), join(raiz, '.codex'))
    await prepareManagedClaudeConfig(join(raiz, 'fi/runtimes/claude'), join(raiz, '.claude'))
    expect(leer('fi/runtimes/codex/auth.json')).toBe('actual-codex')
    expect(leer('fi/runtimes/claude/.credentials.json')).toBe('actual-claude')
    // Y el estado copiado pasa su control de privacidad: no lo descarta.
    expect(leer('fi/runtimes/codex/sessions/s.jsonl')).toBe('sesión')
    expect(leer('fi/runtimes/claude/projects/a.jsonl')).toBe('sesión')
  })

  it('ambas: no toca la nueva', async () => {
    poblar()
    escribir('fi/propio', 'x')
    expect(await prepararDatosDeUsuario(raiz)).toBe(join(raiz, 'fi'))
    expect(readdirSync(join(raiz, 'fi'))).toEqual(['propio'])
  })

  it('vieja ilegible: avisa, abre con la nueva y no deja una copia parcial', async () => {
    poblar()
    chmodSync(join(raiz, VIEJA, 'chats/chats.sqlite3'), 0o000)
    expect(await prepararDatosDeUsuario(raiz)).toBe(join(raiz, 'fi'))
    expect(aviso).toHaveBeenCalledOnce()
    expect(readdirSync(raiz)).toEqual(['@estacion'])
  })

  it('una copia interrumpida se repite entera', async () => {
    poblar()
    escribir(`fi.migrando-${process.pid}/chats/chats.sqlite3`, 'a medi')
    await prepararDatosDeUsuario(raiz)
    expect(leer('fi/chats/chats.sqlite3')).toBe('base')
    expect(readdirSync(raiz).sort()).toEqual(['@estacion', 'fi'])
  })

  it('no sigue enlaces: ni la carpeta entera ni lo que hay dentro', async () => {
    const ajeno = escribir('ajeno/secreto', 'x')
    mkdirSync(join(raiz, '@estacion'))
    symlinkSync(dirname(ajeno), join(raiz, VIEJA))
    await prepararDatosDeUsuario(raiz)
    expect(aviso).toHaveBeenCalledOnce()
    expect(existsSync(join(raiz, 'fi'))).toBe(false)

    rmSync(join(raiz, VIEJA))
    poblar()
    symlinkSync(ajeno, join(raiz, VIEJA, 'runtimes/enlace'))
    await prepararDatosDeUsuario(raiz)
    expect(existsSync(join(raiz, 'fi/chats/chats.sqlite3'))).toBe(true)
    expect(existsSync(join(raiz, 'fi/runtimes/enlace'))).toBe(false)
  })

  it('con el daemon de Estación vivo sigue en la vieja y migra cuando se cierra', async () => {
    poblar()
    const servidor = createServer()
    await new Promise<void>((listo) => servidor.listen(join(raiz, VIEJA, 'daemon-v3.sock'), listo))
    try {
      expect(await prepararDatosDeUsuario(raiz)).toBe(join(raiz, VIEJA))
      expect(existsSync(join(raiz, 'fi'))).toBe(false)
    } finally {
      await new Promise((listo) => servidor.close(listo))
    }
    expect(await prepararDatosDeUsuario(raiz)).toBe(join(raiz, 'fi'))
  })
})
