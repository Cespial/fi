import { describe, expect, it } from 'vitest'
import { reconocerTerminos, TERMINOS_DE_FABRICA } from '../src/main/terminos-dictado.js'

const VOCABULARIO = ['Tribai', 'Gobia', 'Kelsen', ...TERMINOS_DE_FABRICA]
/** Lo que el diccionario de macOS conoce; el resto de cada frase va como palabra rara. */
const conRaras = (texto: string, ...raras: string[]) => reconocerTerminos(texto, VOCABULARIO, raras)

describe('términos mal oídos', () => {
  it.each([
    [
      'Haz conmit y puz de los cambios de Tribay.',
      ['conmit', 'puz', 'Tribay'],
      'Haz commit y push de los cambios de Tribai.',
    ],
    ['COMIT', ['COMIT'], 'commit'],
    ['los comits de govia', ['comits', 'govia'], 'los commits de Gobia'],
    ['Borra el voltree viejo', ['voltree'], 'Borra el worktree viejo'],
    ['el diploy en bercel', ['diploy', 'bercel'], 'el deploy en Vercel'],
    ['dile a kodex y a grock', ['kodex', 'grock'], 'dile a Codex y a Grok'],
    ['Kidex y kelssen', ['Kidex', 'kelssen'], 'Codex y Kelsen'],
    ['quedó pendiente engovia', ['engovia'], 'quedó pendiente en Gobia'],
    ['el Backend degovia', ['Backend', 'degovia'], 'el Backend de Gobia'],
  ])('%s', (oido, raras, dicho) => {
    expect(conRaras(oido, ...raras)).toBe(dicho)
  })

  it('dos palabras inglesas que solo pueden ser un término', () => {
    expect(conRaras('abre un Pool Request y un Work Tree en type script')).toBe(
      'abre un pull request y un worktree en TypeScript',
    )
    expect(conRaras('No hagas bush todavía')).toBe('No hagas push todavía')
  })

  it('escribe los nombres propios con su mayúscula y respeta la de lo demás', () => {
    expect(conRaras('Commit en tribai', 'Commit', 'tribai')).toBe('Commit en Tribai')
  })
})

describe('lo que no se toca', () => {
  it.each([
    'Hazlo con mi cuenta',
    'Fui con mi hermano y vine con mi tía',
    'Nos vemos con Meet a las tres',
    'Dibuja un cómic sobre un rancho tribal en Segovia',
    'Comí con Claudia; esa cláusula del código es pura trivia',
    'El presidente Bush usa la cloud',
  ])('español que el diccionario conoce: %s', (frase) => {
    expect(conRaras(frase, 'Meet')).toBe(frase)
  })

  it('ni siquiera una palabra que suena igual, si está en el diccionario', () => {
    expect(reconocerTerminos('vuelvo a casa', ['Kasa'], [])).toBe('vuelvo a casa')
    expect(reconocerTerminos('abre caza', ['Kasa'], ['caza'])).toBe('abre Kasa')
  })

  it.each(['púchalo', 'parce', 'mergea', 'mergeado', 'commitear', 'deployado', 'tokens', 'Nielsen', 'Kevin', 'Marcel'])(
    'una palabra rara que no es un término: %s',
    (palabra) => {
      expect(conRaras(palabra, palabra)).toBe(palabra)
    },
  )

  it('si se parece a dos términos, no adivina', () => {
    expect(reconocerTerminos('marlena', ['Marlina', 'Marlona'], ['marlena'])).toBe('marlena')
  })

  it('un nombre de proyecto raro no rompe nada', () => {
    expect(reconocerTerminos('hola costrucor', ['constructor', '¿?', 'dos palabras'], ['costrucor'])).toBe(
      'hola costrucor',
    )
  })
})
