import { describe, expect, test } from 'vitest'
import { RegistrosPrograma } from '../src/estado-programa.js'

const b64 = (texto: string) => Buffer.from(texto).toString('base64')
/** Aplica los cuerpos en orden; devuelve cómo queda el resumen. */
function tras(...cuerpos: string[]) {
  const registros = new RegistrosPrograma()
  for (const cuerpo of cuerpos) registros.aplicar(cuerpo)
  return registros.resumen()
}

describe('un informe', () => {
  test.each([
    ['state=idle', { estado: 'idle', motivo: null }],
    ['state=working:progress=40', { estado: 'working', motivo: null }],
    ['state=done', { estado: 'done', motivo: null }],
    ['state=error', { estado: 'error', motivo: null }],
    ['state=blocked:kind=permission', { estado: 'blocked', motivo: 'permission' }],
    ['state=blocked:kind=question', { estado: 'blocked', motivo: 'question' }],
    ['state=blocked:kind=auth', { estado: 'blocked', motivo: 'auth' }],
    // Un motivo que no se conoce cuenta como ausente, y fuera de `blocked` no significa nada.
    ['state=blocked:kind=payment', { estado: 'blocked', motivo: null }],
    ['state=working:kind=auth', { estado: 'working', motivo: null }],
    // Pares sobrantes: desconocidos, malformados, repetidos y con espacios.
    [' state = working :color=red', { estado: 'working', motivo: null }],
    ['basura:=x:MAL=1:progress=4 0:state=done', { estado: 'done', motivo: null }],
    ['state=idle:state=done', { estado: 'done', motivo: null }],
    [
      `state=done:app=claude-code:title=${b64('Título')}:msg=${b64('Listo ✓').replace(/=+$/, '')}`,
      { estado: 'done', motivo: null },
    ],
  ])('%s', (cuerpo, esperado) => {
    expect(tras(cuerpo)).toEqual(esperado)
  })

  test.each([
    ['vacío', ''],
    ['sin estado', 'app=brew'],
    ['estado de otra revisión', 'state=paused'],
    ['base64 roto', 'state=done:msg=a'],
    ['mensaje con un control', `state=done:msg=${b64('a\x1b[2J')}`],
    ['mensaje con un control C1', `state=done:msg=${b64('a\u009bm')}`],
    ['mensaje que no es UTF-8', `state=done:msg=${Buffer.from([0xff]).toString('base64')}`],
    ['título largo', `state=done:title=${b64('x'.repeat(193))}`],
    ['mensaje largo', `state=done:msg=${b64('x'.repeat(2_049))}`],
    ['clave larga', `state=done:${'k'.repeat(17)}=1`],
    ['app larga', `state=done:app=${'a'.repeat(33)}`],
    ['secuencia larga', `state=done${':x=1'.repeat(1_100)}`],
    ['id vacío', 'state=done:id='],
    ['id con un segmento vacío', 'state=done:id=a//b'],
    ['id que ni siquiera es un valor', 'state=done:id=a b'],
    ['id con un segmento largo', `state=done:id=${'a'.repeat(33)}`],
    ['id demasiado hondo', `state=done:id=${Array(9).fill('a').join('/')}`],
    ['id largo', `state=done:id=${Array(4).fill('a'.repeat(32)).join('/')}`],
  ])('se descarta entero: %s', (_caso, cuerpo) => {
    expect(new RegistrosPrograma().aplicar(cuerpo)).toBe(false)
    expect(tras('state=working', cuerpo)).toEqual({ estado: 'working', motivo: null })
  })
})

describe('varios registros', () => {
  test('uno bloqueado manda sobre lo que diga la raíz; el más reciente pone el motivo', () => {
    const eu = 'state=blocked:kind=permission:id=eu'
    expect(tras('state=working', eu)).toEqual({ estado: 'blocked', motivo: 'permission' })
    expect(tras(eu, 'state=blocked:kind=auth:id=us')).toEqual({ estado: 'blocked', motivo: 'auth' })
    expect(tras('state=working', eu, 'state=done:id=eu')).toEqual({ estado: 'working', motivo: null })
  })

  test('sin bloqueos manda la raíz, y sin raíz lo que más dice de los hijos', () => {
    expect(tras('state=idle', 'state=working:id=a')?.estado).toBe('idle')
    expect(tras('state=done:id=a', 'state=working:id=b')?.estado).toBe('working')
    expect(tras('state=done:id=a', 'state=error:id=b', 'state=idle:id=c')?.estado).toBe('error')
  })

  test('clear quita el registro y los de debajo; sin id, todos', () => {
    const tres = ['state=done', 'state=blocked:id=a/b', 'state=working:id=ab']
    expect(tras(...tres, 'state=clear:id=a')?.estado).toBe('done')
    expect(tras('state=working:id=ab', 'state=clear:id=a')?.estado).toBe('working')
    expect(tras(...tres, 'state=clear')).toBeNull()
  })

  test('el prompt suelta lo que estaba en marcha y conserva cómo acabó', () => {
    const registros = new RegistrosPrograma()
    for (const estado of ['working', 'blocked', 'idle', 'done']) registros.aplicar(`state=${estado}:id=${estado}`)
    registros.alPrompt()
    expect(registros.resumen()).toEqual({ estado: 'done', motivo: null })
    registros.vaciar()
    expect(registros.resumen()).toBeNull()
  })

  test('pasado el tope sale el que lleva más sin actualizarse', () => {
    const registros = new RegistrosPrograma()
    registros.aplicar('state=blocked:id=viejo')
    for (let i = 0; i < 255; i++) registros.aplicar(`state=idle:id=n${i}`)
    expect(registros.resumen()?.estado).toBe('blocked')
    registros.aplicar('state=idle:id=uno-mas')
    expect(registros.resumen()?.estado).toBe('idle')
  })
})
