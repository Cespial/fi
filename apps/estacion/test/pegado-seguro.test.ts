import { describe, expect, it, vi } from 'vitest'
import { MAX_TEXTO_TERMINAL } from '../src/shared/ipc-seguro.js'
import { avisoParaPegado, motivoPegadoRechazado, pegarConConfirmacion } from '../src/shared/pegado-seguro.js'

describe('avisoParaPegado', () => {
  it('no interrumpe el pegado de una sola línea', () => {
    expect(avisoParaPegado('git status')).toBeNull()
  })

  it('cuenta CRLF como un solo salto y advierte que puede ejecutar', () => {
    const aviso = avisoParaPegado('git status\r\nnpm test')
    expect(aviso?.lineas).toBe(2)
    expect(aviso?.mensaje).toContain('¿Pegar 2 líneas')
    expect(aviso?.mensaje).toContain('git status\nnpm test')
    expect(aviso?.mensaje).toContain('puede ejecutar comandos')
  })

  it('hace visibles controles y marcas bidireccionales en la vista', () => {
    const aviso = avisoParaPegado('echo ok\nrm\u202E -rf /\u0007')
    expect(aviso?.mensaje).toContain('\\u202e')
    expect(aviso?.mensaje).toContain('�')
  })

  it('recorta vistas enormes sin modificar el conteo', () => {
    const texto = Array.from({ length: 20 }, (_, i) => `línea-${i}-${'x'.repeat(100)}`).join('\n')
    const aviso = avisoParaPegado(texto)
    expect(aviso?.lineas).toBe(20)
    expect(aviso?.mensaje.length).toBeLessThan(500)
    expect(aviso?.mensaje).toContain('…')
  })
})

describe('pegarConConfirmacion', () => {
  it('pega una línea por la función proporcionada sin preguntar', () => {
    const pegar = vi.fn()
    const confirmar = vi.fn(() => false)
    expect(pegarConConfirmacion('git status', pegar, confirmar)).toBe(true)
    expect(confirmar).not.toHaveBeenCalled()
    expect(pegar).toHaveBeenCalledWith('git status')
  })

  it('no pega multilínea si el usuario cancela', () => {
    const pegar = vi.fn()
    expect(pegarConConfirmacion('git status\nnpm test', pegar, () => false)).toBe(false)
    expect(pegar).not.toHaveBeenCalled()
  })

  it('conserva exactamente el texto cuando el usuario confirma', () => {
    const pegar = vi.fn()
    const texto = 'printf "a"\r\nnpm test\n'
    expect(pegarConConfirmacion(texto, pegar, () => true)).toBe(true)
    expect(pegar).toHaveBeenCalledWith(texto)
  })

  it('rechaza antes de copiar un portapapeles mayor a 1 MiB', () => {
    const pegar = vi.fn()
    const texto = 'á'.repeat(MAX_TEXTO_TERMINAL)
    expect(motivoPegadoRechazado(texto)).toContain('1 MiB')
    expect(pegarConConfirmacion(texto, pegar, () => true)).toBe(false)
    expect(pegar).not.toHaveBeenCalled()
  })
})

describe('controles en el pegado', () => {
  const ESCAPE = 'ls\u001b[201~\rtouch /tmp/x\r'

  it('no deja salir del bracketed paste con ESC[201~ ni con su forma C1', () => {
    for (const texto of [ESCAPE, 'ls\u009b201~\ntouch /tmp/x\n']) {
      const pegar = vi.fn<(texto: string) => void>()
      expect(pegarConConfirmacion(texto, pegar, () => true)).toBe(true)
      const pegado = pegar.mock.calls[0]?.[0] ?? ''
      expect(pegado).not.toContain('\u001b')
      expect(pegado).not.toContain('\u009b')
      expect(pegado).toContain('touch /tmp/x')
    }
  })

  it('neutraliza todos los C0, DEL y C1 también en una línea y conserva tab y saltos', () => {
    const controles = Array.from({ length: 0xa0 }, (_, codigo) => codigo)
      .filter((codigo) => codigo < 0x20 || codigo >= 0x7f)
      .map((codigo) => String.fromCharCode(codigo))
    const conservados = ['\t', '\n', '\r']
    for (const control of controles) {
      const pegar = vi.fn<(texto: string) => void>()
      pegarConConfirmacion(`a${control}b`, pegar, () => true)
      const pegado = pegar.mock.calls[0]?.[0] ?? ''
      expect(pegado.includes(control)).toBe(conservados.includes(control))
      expect(pegado).toHaveLength(3)
    }
  })

  it('confirma exactamente el mismo texto que pega', () => {
    const pegar = vi.fn<(texto: string) => void>()
    const confirmar = vi.fn<(mensaje: string) => boolean>(() => true)
    pegarConConfirmacion('echo a\u001b[201~\necho b\u0003', pegar, confirmar)
    const pegado = pegar.mock.calls[0]?.[0] ?? ''
    expect(confirmar.mock.calls[0]?.[0]).toContain(pegado)
  })

  it('mide el límite sobre el texto que se pega, no sobre el original', () => {
    const texto = '\u001b'.repeat(MAX_TEXTO_TERMINAL / 2)
    const pegar = vi.fn()
    expect(motivoPegadoRechazado(texto)).toContain('1 MiB')
    expect(pegarConConfirmacion(texto, pegar, () => true)).toBe(false)
    expect(pegar).not.toHaveBeenCalled()
  })
})
