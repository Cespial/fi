import { describe, expect, it } from 'vitest'
import { reconocerTerminos } from '../src/main/terminos-dictado.js'
import { destinoDeVoz, reconocerDestino, type AgenteAbierto } from '../src/renderer/voz-dirigida.js'

const PROYECTOS = ['Tribai', 'Gobia', 'Kelsen', 'Sitio web'].map((nombre) => ({
  id: nombre.toLowerCase().replace(' ', '-'),
  nombre,
}))
const AGENTES = ['Claude', 'Codex', 'Grok'].map((nombre) => ({ id: nombre.toLowerCase(), nombre }))
const oir = (texto: string) => reconocerDestino(texto, PROYECTOS, AGENTES)

describe('va para otro', () => {
  it.each([
    ['Dile a Gobia que corra las pruebas.', 'gobia', null, 'Corra las pruebas.'],
    ['Tribai, responde solo sí o no', 'tribai', null, 'Responde solo sí o no'],
    ['Gobia, respóndele que sí', 'gobia', null, 'Respóndele que sí'],
    ['Codex de Tribai, contesta la pregunta', 'tribai', 'codex', 'Contesta la pregunta'],
    ['dile a gobia que no toque main', 'gobia', null, 'No toque main'],
    ['Dile a Gobia, que corra las pruebas', 'gobia', null, 'Corra las pruebas'],
    ['Dile a Gobia: corre las pruebas', 'gobia', null, 'Corre las pruebas'],
    ['Dile al de Gobia que suba el PR', 'gobia', null, 'Suba el PR'],
    ['Dile al Claude de Kelsen que siga', 'kelsen', 'claude', 'Siga'],
    ['Dígale a Kelsen que revise la cita', 'kelsen', null, 'Revise la cita'],
    ['Dile a Gobia que copie lo de Tribai', 'gobia', null, 'Copie lo de Tribai'],
    ['Pregúntale a Kelsen por qué falla el índice', 'kelsen', null, 'Por qué falla el índice'],
    ['Pregúntale a Kelsen que por qué falla', 'kelsen', null, 'Por qué falla'],
    ['Pregúntale a Kelsen qué falta', 'kelsen', null, 'Qué falta'],
    ['Pregúntale a Kelsen si ya terminó', 'kelsen', null, 'Si ya terminó'],
    ['Pídele a Codex de Tribai que haga el merge', 'tribai', 'codex', 'Haga el merge'],
    ['Pídele a Codex de Tribai un resumen', 'tribai', 'codex', 'Un resumen'],
    ['Pídele a Codex en Tribai un resumen', 'tribai', 'codex', 'Un resumen'],
    ['Dile a Codex que revise lo que hiciste', null, 'codex', 'Revise lo que hiciste'],
    ['Dile al Sitio web que publique', 'sitio-web', null, 'Publique'],
    ['En Tribai, revisa el PR', 'tribai', null, 'Revisa el PR'],
    ['En el proyecto Gobia, súbelo a staging', 'gobia', null, 'Súbelo a staging'],
    ['Tribai, revisa el PR', 'tribai', null, 'Revisa el PR'],
    ['Tribai, por favor revisa el PR', 'tribai', null, 'Por favor revisa el PR'],
    ['Tribai, muéstrame el error', 'tribai', null, 'Muéstrame el error'],
    ['Tribai, sigue con lo que falta', 'tribai', null, 'Sigue con lo que falta'],
    ['Tribai, no toques las migraciones', 'tribai', null, 'No toques las migraciones'],
    ['Gobia, ¿cómo va el despliegue?', 'gobia', null, '¿Cómo va el despliegue?'],
    ['Codex de Tribai, revisa el PR', 'tribai', 'codex', 'Revisa el PR'],
  ])('%s', (dicho, proyecto, agente, texto) => {
    expect(oir(dicho)).toEqual({ proyecto, agente, texto })
  })

  it('con el nombre mal oído, solo si es raro y suena igual', () => {
    const vocabulario = PROYECTOS.map(({ nombre }) => nombre)
    const con = (dicho: string, ...raras: string[]) => oir(reconocerTerminos(dicho, vocabulario, raras))
    expect(con('Dile a trivai que pare', 'trivai')).toMatchObject({ proyecto: 'tribai', texto: 'Pare' })
    expect(con('Dile a Govia que pare', 'Govia')).toMatchObject({ proyecto: 'gobia' })
    expect(con('Dile a tribal que pare')).toBeNull()
  })
})

describe('se queda donde se dictaba', () => {
  it.each([
    'El informe de Gobia quedó bien',
    'Tribai y Gobia comparten el runner',
    'Gobia quedó bien',
    'Tribai está caído',
    'Tribai sigue caído, mira el registro',
    'Tribai, sigue caído',
    'Tribai, Gobia y Kelsen comparten el runner',
    'Tribai, el runner está frenado',
    'Tribai, responde lento cuando hay carga',
    'Tribai, contesta con un error 500',
    'Tribai responde bien',
    'Tribai, respuesta lista',
    'Tribai, contestador roto',
    'Claude, responde solo sí o no',
    'Responde el correo de Tribai',
    'Contesta que sí',
    'Respóndele a Juan que ya quedó',
    'Tribai, que es el más grande, va primero',
    'Tribai, lista para publicar',
    'Tribai, qué bien quedó',
    'Gobia, como te dije, no se toca',
    'Kelsen, además de Gobia, usa Neon',
    'En Gobia, el informe quedó bien',
    'En Tribai, hay dos migraciones pendientes',
    'En Tribai, cuando termines, avisas',
    'En Gobia tenemos el mismo problema',
    'En Tribai revisa el PR',
    'Revisa el PR de Tribai',
    'Compara Gobia con Tribai',
    'Copia lo que hiciste en Gobia',
    'Haz lo mismo que en Kelsen',
    'Mira si Gobia usa la misma tabla',
    'Y dile a Gobia que corra las pruebas',
    'Cuando acabes, dile a Gobia que corra las pruebas',
    'Escribe un correo que diga: dile a Gobia que pare',
    'Dile a Juan que ya quedó',
    'Dile a Juan de Gobia que ya quedó',
    'Dile a la gente de Gobia que ya quedó',
    'Dile a los de Tribai que ya quedó',
    'Dile al usuario que Gobia está caído',
    'Dile a Gobiano que pare',
    'Dile a Gobia',
    'Dile a Gobia que',
    'Dile a Gobia lo mismo',
    'Dile a Gobia y a Tribai que paren',
    'Dile a Gobia que pare y a Tribai que siga',
    'Dile que Gobia está listo',
    'Dile adiós',
    'Pídele permiso a Gobia',
    'Pídele a Gobia y Tribai un resumen',
    'Pregúntale a mamá si viene',
    'Pregúntale al usuario por qué lo quiere así',
    'Claude, revisa el PR',
    'Claude, ¿cómo vas?',
    'Codex, haz lo mismo',
    'Codex lo hizo mejor que Claude',
    'Usa Codex para esto',
    'Sitio web nuevo para la alcaldía',
    'Corre las pruebas',
    'Sí, dale',
    'Haz un commit y sube la rama',
    '',
    '   ',
    'Tribai',
    'Tribai,',
    'Gobia-dos, revisa el PR',
  ])('%s', (dicho) => {
    expect(oir(dicho)).toBeNull()
  })

  it('dos que se llaman igual no se distinguen', () => {
    const repetidos = [...PROYECTOS, { id: 'otro', nombre: 'góbia' }]
    expect(reconocerDestino('Dile a Gobia que pare', repetidos, AGENTES)).toBeNull()
  })

  it('gana el nombre más largo', () => {
    const conApp = [...PROYECTOS, { id: 'gobia-app', nombre: 'Gobia App' }]
    expect(reconocerDestino('Dile a Gobia App que pare', conApp, AGENTES)?.proyecto).toBe('gobia-app')
    expect(reconocerDestino('Dile a Gobia que pare', conApp, AGENTES)?.proyecto).toBe('gobia')
  })
})

describe('destinoDeVoz', () => {
  const abierto = (sesion: string, proyecto: string | null, agente: string): AgenteAbierto => ({
    sesion,
    proyecto,
    agente,
  })
  const ABIERTOS = [abierto('a', 'gobia', 'codex'), abierto('b', 'gobia', 'claude'), abierto('c', 'tribai', 'claude')]
  const ir = (proyecto: string | null, agente: string | null, desde = 'x', porAbrir: string | null = 'claude') =>
    destinoDeVoz({ proyecto, agente }, ABIERTOS, desde, () => porAbrir)

  it('el último que se usó de ese proyecto, o el que se nombró', () => {
    expect(ir('gobia', null)).toEqual({ sesion: 'a' })
    expect(ir('gobia', 'claude')).toEqual({ sesion: 'b' })
  })
  it('si es el que se tiene delante, dictado normal', () => {
    expect(ir('gobia', null, 'a')).toBeNull()
  })
  it('sin ninguno abierto, el que se abriría; y si no hay cuál, nada', () => {
    expect(ir('kelsen', null)).toEqual({ abrir: { proyecto: 'kelsen', agente: 'claude' } })
    expect(ir('kelsen', null, 'x', null)).toBeNull()
  })
  it('un agente sin proyecto: el único, o el único del proyecto donde se dicta', () => {
    expect(ir(null, 'codex')).toEqual({ sesion: 'a' })
    expect(ir(null, 'claude')).toBeNull()
    expect(ir(null, 'claude', 'a')).toEqual({ sesion: 'b' })
    expect(ir(null, 'grok')).toBeNull()
  })
})
