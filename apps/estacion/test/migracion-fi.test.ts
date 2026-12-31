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
    escribir(`${VIEJA}/zdot/.zsh_history`, 'ls')
    for (const descartado of [
      'zdot/.zshrc',
      // Del chat que hubo: se queda donde está.
      'chats/chats.sqlite3',
      'runtimes/claude/projects/a.jsonl',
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
      'zdot',
      'zdot/.zsh_history',
    ])
    expect(leer('fi/Local Storage/leveldb/000003.log')).toBe('preferencias')
    expect([modo('fi'), modo('fi/zdot'), modo('fi/zdot/.zsh_history')]).toEqual([0o700, 0o700, 0o600])
    expect(readdirSync(join(raiz, VIEJA), { recursive: true })).toEqual(antes)
    expect(readdirSync(raiz).sort()).toEqual(['@estacion', 'fi'])
    expect(aviso).not.toHaveBeenCalled()
  })

  it('ambas: no toca la nueva', async () => {
    poblar()
    escribir('fi/propio', 'x')
    expect(await prepararDatosDeUsuario(raiz)).toBe(join(raiz, 'fi'))
    expect(readdirSync(join(raiz, 'fi'))).toEqual(['propio'])
  })

  it('vieja ilegible: avisa, abre con la nueva y no deja una copia parcial', async () => {
    poblar()
    chmodSync(join(raiz, VIEJA, 'zdot/.zsh_history'), 0o000)
    expect(await prepararDatosDeUsuario(raiz)).toBe(join(raiz, 'fi'))
    expect(aviso).toHaveBeenCalledOnce()
    expect(readdirSync(raiz)).toEqual(['@estacion'])
  })

  it('una copia interrumpida se repite entera', async () => {
    poblar()
    escribir(`fi.migrando-${process.pid}/zdot/.zsh_history`, 'l')
    await prepararDatosDeUsuario(raiz)
    expect(leer('fi/zdot/.zsh_history')).toBe('ls')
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
    symlinkSync(ajeno, join(raiz, VIEJA, 'Local Storage/enlace'))
    await prepararDatosDeUsuario(raiz)
    expect(existsSync(join(raiz, 'fi/zdot/.zsh_history'))).toBe(true)
    expect(existsSync(join(raiz, 'fi/Local Storage/enlace'))).toBe(false)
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
