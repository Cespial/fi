import { describe, expect, it } from 'vitest'
import {
  AGENTES_POR_DEFECTO,
  argumentosDeApertura,
  AVISO_CARPETA_AJENA,
  AVISO_DUENO_AJENO,
  AVISO_ESCRITURA_AJENA,
  AVISO_NO_ES_ARCHIVO,
  avisoDeDesconfianza,
  esAgenteConfig,
  esListaDeAvisos,
  esListaDeProyectos,
  expandirCarpeta,
  fusionarAgentes,
  fusionarEjecutables,
  fusionarProyectos,
  MAX_BUCLES,
  MAX_PROCESOS,
  MAX_PROYECTOS,
  esRemoto,
  modoBucle,
  type AgenteConfig,
} from '../src/proyectos.js'

const CCA: AgenteConfig = {
  id: 'cca',
  nombre: 'Claude',
  comando: 'cca',
  argumentos: ['auto'],
  flagModelo: '--model',
  modelos: [],
  integracion: 'claude',
  bucle: null,
}
const MUDO: AgenteConfig = { ...CCA, id: 'mudo', nombre: 'Mudo', integracion: 'ninguna' }
const AGENTES = [CCA, MUDO]

const proceso = { id: 'dev', nombre: 'dev', comando: 'pnpm dev' }
const bucle = { id: 'verde', nombre: 'Pruebas en verde', agente: 'cca', verificar: 'pnpm test', encargo: 'Arregla.' }
const proyecto = { id: 'gobia', nombre: 'Gobia', carpeta: '~/40-Desarrollo/gobia' }

const fusionar = (proyectos: unknown) => fusionarProyectos(proyectos, AGENTES)

describe('arranque', () => {
  const leer = (global: unknown, deProyecto?: unknown, aviso: string | null = null) => {
    const crudo = { arranque: global, proyectos: [{ ...proyecto, arranque: deProyecto }] }
    const { arranque, proyectos, avisos } = fusionarEjecutables(crudo, aviso)
    return { global: arranque, proyecto: proyectos[0]?.arranque, avisos }
  }

  it('sin el campo, o con `null`, no hay informe', () => {
    expect(leer(undefined)).toEqual({ global: null, proyecto: undefined, avisos: [] })
    expect(leer(null, null)).toEqual({ global: null, proyecto: undefined, avisos: [] })
  })

  it('el global, el del proyecto y `false`, hasta 4.000 caracteres', () => {
    expect(leer('Lee:\n\ta', 'Mira.')).toEqual({ global: 'Lee:\n\ta', proyecto: 'Mira.', avisos: [] })
    expect(leer('x'.repeat(4_000), false)).toMatchObject({ global: 'x'.repeat(4_000), proyecto: false, avisos: [] })
    const { proyectos } = fusionarEjecutables({ proyectos: [{ ...proyecto, arranque: false }] })
    expect(esListaDeProyectos(proyectos)).toBe(true)
    expect(esListaDeProyectos([{ ...proyectos[0], arranque: 'a\rb' }])).toBe(false)
  })

  it.each([['x'.repeat(4_001)], [' \n'], ['a\rb'], ['a\u001bb'], [7], [true]])(
    'uno inválido se descarta con aviso y sin llevarse el proyecto: %j',
    (malo) => {
      expect(leer(malo, malo)).toEqual({
        global: null,
        proyecto: undefined,
        avisos: ['«arranque» no es válido.', 'Gobia, «arranque» no es válido.'],
      })
      expect(fusionarEjecutables({ proyectos: [{ ...proyecto, arranque: malo }] }).proyectos).toHaveLength(1)
    },
  )

  it('un archivo ajeno no aporta encargo, y se dice', () => {
    expect(fusionarEjecutables({ arranque: 'Lee.' }, AVISO_ESCRITURA_AJENA)).toMatchObject({
      arranque: null,
      avisos: [AVISO_ESCRITURA_AJENA],
    })
  })
})

describe('fusionarAgentes: integración y bucle', () => {
  const base = { nombre: 'X', comando: 'x' }
  const leer = (entrada: object) => fusionarAgentes([{ ...base, ...entrada }])[0]!

  it('sin el campo, solo los ids claude, codex y grok se integran', () => {
    expect(AGENTES_POR_DEFECTO.map(({ integracion }) => integracion)).toEqual(['claude', 'codex', 'grok', 'ninguna'])
    expect(leer({ id: 'claude' }).integracion).toBe('claude')
    expect(leer({ id: 'codex' }).integracion).toBe('codex')
    expect(leer({ id: 'grok' }).integracion).toBe('grok')
    // El nombre del comando no se interpreta.
    expect(leer({ id: 'cca', comando: 'claude' })).toMatchObject({ integracion: 'ninguna', bucle: null })
  })

  it('el archivo manda', () => {
    expect(leer({ id: 'claude', integracion: 'ninguna' }).integracion).toBe('ninguna')
    expect(leer({ id: 'sh', bucle: ['-c', 'cat >/dev/null; touch x'] }).bucle).toEqual([
      '-c',
      'cat >/dev/null; touch x',
    ])
  })

  it('descarta un agente con integración o bucle inválidos', () => {
    expect(esAgenteConfig(CCA)).toBe(true)
    expect(esAgenteConfig({ ...CCA, integracion: 'gemini' })).toBe(false)
    expect(esAgenteConfig({ ...CCA, integracion: undefined })).toBe(false)
    expect(esAgenteConfig({ ...CCA, bucle: ['a\nb'] })).toBe(false)
    expect(esAgenteConfig({ ...CCA, bucle: undefined })).toBe(false)
  })

  it('remoto: solo con integración claude, apagado por defecto, y nunca en un bucle', () => {
    expect(leer({ id: 'claude' })).not.toHaveProperty('remoto')
    expect(argumentosDeApertura(CCA)).toEqual(CCA.argumentos)
    const remoto = leer({ id: 'claude', argumentos: ['auto'], remoto: true })
    expect(esRemoto(remoto)).toBe(true)
    expect(argumentosDeApertura(remoto)).toEqual(['auto', '--remote-control'])
    expect(modoBucle(remoto)).not.toContain('--remote-control')
    // Puesta a mano no se repite, y el pie también lo dice.
    for (const argumento of ['--remote-control', '--remote-control=x', '--rc']) {
      const aMano = { ...remoto, remoto: false, argumentos: [argumento] }
      expect([esRemoto(aMano), argumentosDeApertura({ ...aMano, remoto: true })]).toEqual([true, [argumento]])
    }
    const codex = leer({ id: 'codex', remoto: true })
    expect([esRemoto(codex), argumentosDeApertura(codex)]).toEqual([false, []])
    expect(esAgenteConfig({ ...CCA, remoto: 'sí' })).toBe(false)
  })

  it('modoBucle: lo declarado, el modo de la integración, o nada', () => {
    expect(modoBucle(CCA)).toEqual(['-p', '--output-format', 'stream-json', '--verbose'])
    expect(modoBucle({ ...CCA, integracion: 'codex' })).toEqual(['exec', '-'])
    // Grok no lee el encargo por stdin; con el archivo, tampoco sale en `ps`.
    expect(modoBucle({ ...CCA, integracion: 'grok' })).toEqual(['--prompt-file', '/dev/stdin'])
    expect(modoBucle({ ...CCA, bucle: ['-p'] })).toEqual(['-p'])
    expect(modoBucle(MUDO)).toBeNull()
  })
})

describe('fusionarProyectos', () => {
  it('sin la clave no hay proyectos ni avisos', () => {
    expect(fusionar(undefined)).toEqual({ proyectos: [], avisos: [] })
    expect(fusionar([])).toEqual({ proyectos: [], avisos: [] })
  })

  it('completa lo ausente y descarta las claves desconocidas', () => {
    const leido = fusionar([
      {
        ...proyecto,
        extra: 1,
        procesos: [
          { id: 'agente', nombre: 'Claude', agente: 'cca', extra: 1 },
          proceso,
          { ...proceso, id: 'runner', soloLectura: true },
        ],
        bucles: [bucle],
      },
    ])
    expect(leido).toEqual({
      proyectos: [
        {
          ...proyecto,
          procesos: [
            { id: 'agente', nombre: 'Claude', comando: null, agente: 'cca', soloLectura: false },
            { ...proceso, agente: null, soloLectura: false },
            { ...proceso, id: 'runner', agente: null, soloLectura: true },
          ],
          bucles: [{ ...bucle, vueltas: 5, minutosAgente: 45, minutosVerificar: 15 }],
        },
      ],
      avisos: [],
    })
    expect(esListaDeProyectos(leido.proyectos)).toBe(true)
  })

  it.each([
    ['id con mayúsculas', { id: 'Gobia' }, '«id» no es válido'],
    ['id ausente', { id: undefined }, 'falta «id»'],
    ['nombre en blanco', { nombre: '  ' }, '«nombre» no es válido'],
    ['nombre largo', { nombre: 'a'.repeat(65) }, '«nombre» no es válido'],
    ['nombre con salto', { nombre: 'a\nb' }, '«nombre» no es válido'],
    ['carpeta relativa', { carpeta: 'gobia' }, '«carpeta» no es válido'],
    ['carpeta de otro usuario', { carpeta: '~root/x' }, '«carpeta» no es válido'],
    ['carpeta que sube', { carpeta: '~/a/../b' }, '«carpeta» no es válido'],
    ['carpeta larga', { carpeta: `/${'a'.repeat(1_024)}` }, '«carpeta» no es válido'],
  ])('descarta solo el proyecto inválido: %s', (_caso, cambios, motivo) => {
    const { proyectos, avisos } = fusionar([
      { ...proyecto, ...cambios },
      { ...proyecto, id: 'bueno' },
    ])
    expect(proyectos.map(({ id }) => id)).toEqual(['bueno'])
    expect(avisos).toHaveLength(1)
    expect(avisos[0]).toMatch(/^Proyecto 1\b/)
    expect(avisos[0]).toContain(motivo)
  })

  it('acepta la carpeta personal, la raíz y puntos que no suben', () => {
    for (const carpeta of ['~', '~/', '/', '/tmp/a..b', '~/.fi']) {
      expect(fusionar([{ ...proyecto, carpeta }]).proyectos).toHaveLength(1)
    }
  })

  it.each([
    ['sin comando ni agente', { comando: undefined }, 'falta el comando o el agente.'],
    ['con ambos', { agente: 'cca' }, 'lleva comando o agente, no ambos'],
    ['agente desconocido', { comando: undefined, agente: 'otro' }, 'el agente «otro» no existe'],
    ['solo lectura con agente', { comando: undefined, agente: 'cca', soloLectura: true }, 'soloLectura solo vale con'],
    ['comando con salto', { comando: 'a\nb' }, '«comando» no es válido'],
    ['comando con espacio inicial', { comando: ' ls' }, '«comando» no es válido'],
    ['comando largo', { comando: 'a'.repeat(2_049) }, '«comando» no es válido'],
    ['soloLectura que no es booleano', { soloLectura: 'sí' }, '«soloLectura» no es válido'],
  ])('descarta solo el proceso inválido: %s', (_caso, cambios, motivo) => {
    const { proyectos, avisos } = fusionar([
      {
        ...proyecto,
        procesos: [
          { ...proceso, ...cambios },
          { ...proceso, id: 'bueno' },
        ],
      },
    ])
    expect(proyectos[0]?.procesos.map(({ id }) => id)).toEqual(['bueno'])
    expect(avisos).toEqual([expect.stringMatching(/^Gobia, proceso 1: .*\.$/)])
    expect(avisos[0]).toContain(motivo)
  })

  it.each([
    ['sin encargo', { encargo: '' }, '«encargo» no es válido'],
    ['encargo largo', { encargo: 'a'.repeat(16_001) }, '«encargo» no es válido'],
    ['encargo con escape', { encargo: 'a\u001b[2J' }, '«encargo» no es válido'],
    ['encargo con retorno de carro', { encargo: 'a\rb' }, '«encargo» no es válido'],
    ['sin verificar', { verificar: undefined }, 'falta «verificar»'],
    ['cero vueltas', { vueltas: 0 }, '«vueltas» no es válido'],
    ['demasiadas vueltas', { vueltas: 21 }, '«vueltas» no es válido'],
    ['vueltas con decimales', { vueltas: 1.5 }, '«vueltas» no es válido'],
    ['demasiados minutos de agente', { minutosAgente: 241 }, '«minutosAgente» no es válido'],
    ['demasiados minutos de verificación', { minutosVerificar: 121 }, '«minutosVerificar» no es válido'],
    ['agente desconocido', { agente: 'otro' }, 'el agente «otro» no existe'],
    ['agente sin modo', { agente: 'mudo' }, 'el agente Mudo no declara cómo correr sin interacción (campo `bucle`)'],
  ])('descarta solo el bucle inválido: %s', (_caso, cambios, motivo) => {
    const { proyectos, avisos } = fusionar([
      {
        ...proyecto,
        bucles: [
          { ...bucle, ...cambios },
          { ...bucle, id: 'bueno', encargo: 'uno\n\tdos' },
        ],
      },
    ])
    expect(proyectos[0]?.bucles.map(({ id }) => id)).toEqual(['bueno'])
    expect(avisos).toEqual([expect.stringMatching(/^Gobia, bucle 1: .*\.$/)])
    expect(avisos[0]).toContain(motivo)
  })

  it('se queda con el primero de un id repetido, sin mezclar listas', () => {
    const { proyectos, avisos } = fusionar([
      { ...proyecto, procesos: [proceso, { ...proceso, nombre: 'otro' }], bucles: [{ ...bucle, id: 'dev' }] },
      { ...proyecto, nombre: 'Otro', procesos: [{}] },
    ])
    expect(proyectos).toHaveLength(1)
    expect(proyectos[0]).toMatchObject({ nombre: 'Gobia', procesos: [{ nombre: 'dev' }], bucles: [{ id: 'dev' }] })
    expect(avisos).toEqual(['Gobia, proceso 2: el id ya existe.', 'Proyecto 2 («gobia»): el id ya existe.'])
  })

  it('dice qué no es una lista o un objeto y conserva el resto', () => {
    expect(fusionar({}).avisos).toEqual(['Proyectos: debe ser una lista.'])
    const { proyectos, avisos } = fusionar([null, 'x', { ...proyecto, procesos: 'dev', bucles: [[]] }])
    expect(proyectos).toMatchObject([{ id: 'gobia', procesos: [], bucles: [] }])
    expect(avisos).toEqual([
      'Proyecto 1: debe ser un objeto.',
      'Proyecto 2: debe ser un objeto.',
      'Gobia, procesos: debe ser una lista.',
      'Gobia, bucle 1: debe ser un objeto.',
    ])
  })

  it('acota proyectos, procesos y bucles, y lo dice', () => {
    const varios = <T extends object>(n: number, base: T) =>
      Array.from({ length: n }, (_, i) => ({ ...base, id: `x${i}` }))
    const { proyectos, avisos } = fusionar([
      { ...proyecto, procesos: varios(MAX_PROCESOS + 1, proceso), bucles: varios(MAX_BUCLES + 2, bucle) },
      ...varios(MAX_PROYECTOS, proyecto),
    ])
    expect(proyectos).toHaveLength(MAX_PROYECTOS)
    expect(proyectos[0]?.procesos).toHaveLength(MAX_PROCESOS)
    expect(proyectos[0]?.bucles).toHaveLength(MAX_BUCLES)
    expect(avisos).toEqual([
      `Gobia, procesos: solo se usan los primeros ${MAX_PROCESOS}.`,
      `Gobia, bucles: solo se usan los primeros ${MAX_BUCLES}.`,
      `Proyectos: solo se usan los primeros ${MAX_PROYECTOS}.`,
    ])
  })

  it('da como mucho ocho avisos y cuenta los que faltan', () => {
    const { avisos } = fusionar(Array(12).fill(null))
    expect(avisos).toHaveLength(8)
    expect(avisos.at(-1)).toBe('Y 5 avisos más.')
    expect(esListaDeAvisos(avisos)).toBe(true)
    expect(fusionar(Array(8).fill(null)).avisos.at(-1)).toBe('Proyecto 8: debe ser un objeto.')
  })
})

describe('esListaDeProyectos y esListaDeAvisos: el límite que cruza el IPC', () => {
  const completo = fusionar([{ ...proyecto, procesos: [proceso], bucles: [bucle] }]).proyectos[0]!

  it('exige la forma completa, sin extras ni repetidos', () => {
    expect(esListaDeProyectos([])).toBe(true)
    expect(esListaDeProyectos([completo])).toBe(true)
    expect(esListaDeProyectos([completo, completo])).toBe(false)
    expect(esListaDeProyectos([{ ...completo, extra: 1 }])).toBe(false)
    expect(esListaDeProyectos([{ ...completo, bucles: undefined }])).toBe(false)
    expect(esListaDeProyectos([{ ...completo, procesos: [completo.procesos[0], completo.procesos[0]] }])).toBe(false)
    expect(esListaDeProyectos([{ ...completo, procesos: [{ ...completo.procesos[0], comando: 'a\rb' }] }])).toBe(false)
    expect(esListaDeProyectos(Array.from({ length: 33 }, (_, i) => ({ ...completo, id: `x${i}` })))).toBe(false)
    expect(esListaDeProyectos(undefined)).toBe(false)
  })

  it('acota los avisos', () => {
    expect(esListaDeAvisos([])).toBe(true)
    expect(esListaDeAvisos(['a'.repeat(200)])).toBe(true)
    expect(esListaDeAvisos(['a'.repeat(201)])).toBe(false)
    expect(esListaDeAvisos(['a\nb'])).toBe(false)
    expect(esListaDeAvisos(Array(9).fill('a'))).toBe(false)
  })
})

describe('expandirCarpeta', () => {
  it.each([
    ['~', '/Users/x'],
    ['~/', '/Users/x'],
    ['~/a/b/', '/Users/x/a/b'],
    ['/tmp//a/./b', '/tmp/a/b'],
    ['/', '/'],
  ])('%s → %s', (carpeta, esperada) => {
    expect(expandirCarpeta(carpeta, '/Users/x')).toBe(esperada)
  })
})

describe('fusionarEjecutables', () => {
  const crudo = { agentes: [CCA], proyectos: [proyecto] }

  it('valida los proyectos contra los agentes del mismo archivo', () => {
    const procesos = [{ id: 'agente', nombre: 'Claude', agente: 'cca' }]
    const leido = fusionarEjecutables({ agentes: [CCA], proyectos: [{ ...proyecto, procesos }] })
    expect(leido).toMatchObject({ agentes: [CCA], proyectos: [{ procesos: [{ agente: 'cca' }] }], avisos: [] })
  })

  it('un archivo escribible por otros no aporta nada que se ejecute', () => {
    expect(fusionarEjecutables(crudo, AVISO_ESCRITURA_AJENA)).toEqual({
      agentes: AGENTES_POR_DEFECTO,
      proyectos: [],
      arranque: null,
      avisos: [AVISO_ESCRITURA_AJENA],
    })
    // Sin comandos en el archivo no se ignoró nada: no hay de qué avisar.
    expect(fusionarEjecutables({ fontSize: 14 }, AVISO_ESCRITURA_AJENA).avisos).toEqual([])
    // El dictado no se ejecuta, pero cambia lo que se escribe en una terminal.
    expect(fusionarEjecutables({ dictado: {} }, AVISO_ESCRITURA_AJENA).avisos).toEqual([AVISO_ESCRITURA_AJENA])
  })

  it('lo que no es un objeto da los valores por defecto', () => {
    for (const valor of [null, [], 'x']) {
      expect(fusionarEjecutables(valor)).toEqual({
        agentes: AGENTES_POR_DEFECTO,
        proyectos: [],
        arranque: null,
        avisos: [],
      })
    }
  })

  it('lo que no es un archivo se dice aunque no se haya leído nada', () => {
    expect(fusionarEjecutables(null, AVISO_NO_ES_ARCHIVO).avisos).toEqual([AVISO_NO_ES_ARCHIVO])
  })
})

describe('avisoDeDesconfianza', () => {
  const archivo = { mode: 0o100600, uid: 501 }
  const carpeta = { mode: 0o040700, uid: 501 }

  it.each([
    ['propio y privado', archivo, [carpeta], null],
    ['legible por otros', { ...archivo, mode: 0o100644 }, [{ ...carpeta, mode: 0o040755 }], null],
    ['de root', { ...archivo, uid: 0 }, [{ ...carpeta, uid: 0 }], null],
    ['un FIFO', { ...archivo, mode: 0o010600 }, [carpeta], AVISO_NO_ES_ARCHIVO],
    ['una carpeta', { ...archivo, mode: 0o040700 }, [carpeta], AVISO_NO_ES_ARCHIVO],
    ['de otro usuario', { ...archivo, uid: 502 }, [carpeta], AVISO_DUENO_AJENO],
    ['escribible por el grupo', { ...archivo, mode: 0o100620 }, [carpeta], AVISO_ESCRITURA_AJENA],
    ['escribible por todos', { ...archivo, mode: 0o100602 }, [carpeta], AVISO_ESCRITURA_AJENA],
    ['en una carpeta escribible por otros', archivo, [{ ...carpeta, mode: 0o040770 }], AVISO_CARPETA_AJENA],
    ['en una carpeta de otro usuario', archivo, [{ ...carpeta, uid: 502 }], AVISO_CARPETA_AJENA],
    ['enlazado a una carpeta ajena', archivo, [carpeta, { ...carpeta, mode: 0o041777 }], AVISO_CARPETA_AJENA],
  ])('%s', (_caso, datos, carpetas, esperado) => {
    expect(avisoDeDesconfianza(datos, carpetas, 501)).toBe(esperado)
  })
})
