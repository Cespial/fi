import xtermHeadless from '@xterm/headless'
import type { Terminal } from '@xterm/xterm'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { anotarIntacta, anotarLineaEnviada, conservarBloques } from '../src/renderer/bloques-store.js'
import {
  alLlegarConLinea,
  anotarTecleado,
  esperarConLinea,
  olvidarPrompts,
  promptVacio,
  vigilarPrompt,
} from '../src/renderer/prompt-vacio.js'

const ID = 'abcdefabcdefabcd'
const A = '\x1b]133;A\x07'
const C = '\x1b]133;C\x07'
const PROMPT = `${A}yo ~ % \x1b[K\x1b[?2004h`
let term: Terminal
let soltar: () => void
const sale = (datos: string) => new Promise<void>((listo) => term.write(datos, listo))
const teclea = (...datos: string[]) => datos.forEach((uno) => anotarTecleado(ID, uno))

beforeEach(() => {
  term = new xtermHeadless.Terminal({ cols: 40, rows: 8, allowProposedApi: true }) as unknown as Terminal
  soltar = vigilarPrompt(term, ID)
})
afterEach(() => {
  soltar()
  olvidarPrompts(new Set())
  conservarBloques(new Set())
})

describe('consta vacío', () => {
  it('en su prompt, también después de comandos y de ⌃C', async () => {
    expect(promptVacio(ID)).toBe(false)
    await sale(PROMPT)
    expect(promptVacio(ID)).toBe(true)
    teclea('l', 's', '\r')
    await sale(`ls\r\n\x1b[?2004l${C}a b\r\n${PROMPT}`)
    expect(promptVacio(ID)).toBe(true)
    teclea('borra', '\x03')
    await sale(`borra^C\r\n${PROMPT}`)
    expect(promptVacio(ID)).toBe(true)
  })

  it('recién abierta por fi, aunque su primer prompt llegara antes que la vista', () => {
    anotarIntacta(ID)
    expect(promptVacio(ID)).toBe(true)
    teclea('x')
    expect(promptVacio(ID)).toBe(false)
  })
})

describe('no consta', () => {
  it('con algo escrito, aunque se borre o el cursor vuelva al principio', async () => {
    await sale(PROMPT)
    teclea('x', '\x7f')
    expect(promptVacio(ID)).toBe(false)
  })

  it('con una línea que no tecleó el usuario', async () => {
    await sale(`${PROMPT}git merge`)
    expect(promptVacio(ID)).toBe(false)
    olvidarPrompts(new Set())
    anotarIntacta(ID)
    esperarConLinea('/p')
    alLlegarConLinea(ID, '/q')
    expect(promptVacio(ID)).toBe(true)
    alLlegarConLinea(ID, '/p')
    expect(promptVacio(ID)).toBe(false)
  })

  it('con un comando corriendo, o lo tecleado mientras corría', async () => {
    await sale(PROMPT)
    teclea('sleep 5\r')
    await sale(`sleep 5\r\n\x1b[?2004l${C}`)
    expect(promptVacio(ID)).toBe(false)
    teclea('git pu')
    await sale(PROMPT)
    expect(promptVacio(ID)).toBe(false)
  })

  it('a mitad de una orden de varias líneas', async () => {
    await sale(PROMPT)
    teclea('for i in 1\r')
    await sale('for i in 1\r\nfor> \x1b[?2004h')
    expect(promptVacio(ID)).toBe(false)
  })

  it.each(['[1] 4242', '[2]  + 4242 suspended  vim', '[1]    running    npm run dev'])(
    'con un trabajo detrás: %s',
    async (dice) => {
      await sale(PROMPT)
      teclea('algo &\r')
      await sale(`algo &\r\n${C}${dice}\r\n${PROMPT}`)
      expect(promptVacio(ID)).toBe(false)
      teclea('clear\r')
      await sale(`${C}\x1b[H\x1b[2J\x1b[3J${PROMPT}`)
      expect(promptVacio(ID)).toBe(false)
    },
  )

  it('sin marcas, dentro de un programa de pantalla entera, o al soltar la vista', async () => {
    await sale('$ \x1b[?2004h')
    expect(promptVacio(ID)).toBe(false)
    await sale(PROMPT)
    await sale('\x1b[?1049h')
    expect(promptVacio(ID)).toBe(false)
    await sale('\x1b[?1049l')
    soltar()
    expect(promptVacio(ID)).toBe(false)
    anotarIntacta(ID)
    anotarLineaEnviada(ID)
    expect(promptVacio(ID)).toBe(false)
  })
})
