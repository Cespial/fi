import { describe, expect, it, vi } from 'vitest'
import { MAX_TEXTO_TERMINAL } from '../src/shared/ipc-seguro.js'
import {
  avisoParaPegado,
  motivoPegadoRechazado,
  pegarConConfirmacion,
  textoParaAgente,
} from '../src/shared/pegado-seguro.js'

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
    expect(aviso?.mensaje).toContain('rm⟨U+202E⟩ -rf')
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

const ESCONDIDOS = {
  etiquetas: 'hola\u{e0069}\u{e0067}',
  bidi: 'rm \u202efdp.txt',
  'ancho cero': 'git\u200b status',
  'selectores raros': 'hola\u{e0100}\u{e0101}',
  'bandera con cola': '\u{1f3f4}\u{e0068}\u{e0069}',
}
const NORMALES = [
  '¿Qué pasó, señor Núñez? «Ya quedó» — 100 % … €',
  'café con tilde suelta: cafe\u0301',
  '👩‍💻 👩🏽‍💻 👨‍👩‍👧‍👦 🏳️‍🌈 🇨🇴 1️⃣ ❤️ ☎︎ 👍🏿 🏴\u{e0067}\u{e0062}\u{e0065}\u{e006e}\u{e0067}\u{e007f}',
  'columna\tcon tabulador',
]

describe('texto invisible', () => {
  it.each(Object.entries(ESCONDIDOS))(
    '%s: en una sola línea también se avisa, con la marca a la vista',
    (_que, texto) => {
      const mensaje = avisoParaPegado(texto)?.mensaje
      expect(mensaje).toContain('caracteres invisibles')
      expect(mensaje).toMatch(/⟨U\+[0-9A-F]{4,6}⟩/)
      const pegar = vi.fn()
      expect(pegarConConfirmacion(texto, pegar, () => false)).toBe(false)
      expect(pegar).not.toHaveBeenCalled()
      expect(textoParaAgente(texto)).not.toMatch(/\p{Cf}|\p{Variation_Selector}/u)
    },
  )

  it.each(NORMALES)('«%s» ni avisa ni cambia', (texto) => {
    expect(avisoParaPegado(texto)).toBeNull()
    expect(textoParaAgente(texto)).toBe(texto)
  })

  it('entre varias líneas se dicen las dos cosas', () => {
    const mensaje = avisoParaPegado('uno\r\ndos\u200b')?.mensaje
    expect(mensaje).toContain('¿Pegar 2 líneas')
    expect(mensaje).toContain('puede ejecutar comandos')
    expect(mensaje).toContain('dos⟨U+200B⟩')
  })

  it('entre corchetes varias líneas no preguntan; lo invisible, sí', () => {
    const confirmar = vi.fn(() => false)
    const pegar = vi.fn()
    expect(pegarConConfirmacion('uno\ndos\n', pegar, confirmar, true)).toBe(true)
    expect(pegar).toHaveBeenCalledExactlyOnceWith('uno\ndos\n')
    expect(confirmar).not.toHaveBeenCalled()
    expect(pegarConConfirmacion('uno\ndos\u200b', pegar, confirmar, true)).toBe(false)
    expect(pegarConConfirmacion('uno\ndos', pegar, confirmar, false)).toBe(false)
    expect(confirmar).toHaveBeenCalledTimes(2)
  })

  it('un pegado enorme no tarda', () => {
    const texto = 'á👩‍💻 texto '.repeat(40_000) + '\u200b'
    const antes = performance.now()
    expect(avisoParaPegado(texto)).not.toBeNull()
    expect(performance.now() - antes).toBeLessThan(2_000)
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
