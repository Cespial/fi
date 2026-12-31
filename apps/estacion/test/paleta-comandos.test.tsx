// @vitest-environment jsdom

import '@testing-library/jest-dom/vitest'
import { act, cleanup, createEvent, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { PaletaComandos, type ComandoPaleta, type PropsProyectos } from '../src/renderer/PaletaComandos.js'
import type { AgenteConfig, BucleConfig, ProcesoConfig, ProyectoConfig } from '../src/shared/config-tipos.js'

const orden: string[] = []

beforeEach(() => {
  orden.length = 0
  HTMLDialogElement.prototype.showModal = vi.fn(function (this: HTMLDialogElement) {
    this.setAttribute('open', '')
  })
  HTMLDialogElement.prototype.close = vi.fn(function (this: HTMLDialogElement) {
    orden.push('dialogo cerrado')
    this.removeAttribute('open')
  })
})
afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

const comando = (id: string, cambios: Partial<ComandoPaleta> = {}): ComandoPaleta => ({
  id,
  titulo: id,
  ejecutar: vi.fn(() => orden.push(`ejecuta ${id}`)),
  ...cambios,
})
const CLAUDE: AgenteConfig = {
  id: 'claude',
  nombre: 'Claude',
  comando: 'claude',
  argumentos: [],
  flagModelo: '--model',
  modelos: ['sonnet', 'opus'],
  integracion: 'claude',
  bucle: null,
}
const AIDER: AgenteConfig = {
  id: 'aider',
  nombre: 'Aider',
  comando: 'aider',
  argumentos: ['--no-auto-commits'],
  flagModelo: null,
  modelos: ['ignorado'],
  integracion: 'ninguna',
  bucle: null,
}
const SIN_MODELOS: AgenteConfig = { ...CLAUDE, id: 'codex', nombre: 'Codex', comando: 'codex', modelos: [] }

type Props = Parameters<typeof PaletaComandos>[0]
function montar(cambios: Partial<Props> = {}) {
  const props: Props = {
    modo: 'comandos',
    comandos: [comando('Uno'), comando('Dos'), comando('Tres', { atajo: '⌘B' })],
    agentes: [CLAUDE, AIDER, SIN_MODELOS],
    onAbrirAgente: vi.fn(),
    onCerrar: vi.fn(() => orden.push('onCerrar')),
    ...cambios,
  }
  const vista = render(<PaletaComandos {...props} />)
  return { props, cambiar: (otros: Partial<Props>) => vista.rerender(<PaletaComandos {...props} {...otros} />) }
}
const campo = () => screen.getByRole('combobox')
const tecla = (key: string, resto: object = {}) => fireEvent.keyDown(campo(), { key, ...resto })
const elegido = () => screen.getByRole('option', { selected: true })
const opciones = () => screen.getAllByRole('option').map((opcion) => opcion.textContent)

describe('paleta de comandos', () => {
  it('cerrada no pinta nada', () => {
    montar({ modo: null })
    expect(screen.queryByRole('dialog', { hidden: true })).not.toBeInTheDocument()
  })

  it('abre con el foco en el campo vacío y marca el primero, sin rótulos ni ayudas', () => {
    montar()
    expect(screen.getByRole('dialog', { name: 'Paleta de comandos' })).toBeInTheDocument()
    expect(campo()).toHaveFocus()
    expect(campo()).not.toHaveAttribute('placeholder')
    expect(screen.queryByRole('group')).not.toBeInTheDocument()
    expect(screen.queryByRole('button')).not.toBeInTheDocument()
    expect(opciones()).toEqual(['Uno', 'Dos', 'Tres⌘B'])
    expect(elegido()).toHaveTextContent('Uno')
    expect(campo()).toHaveAttribute('aria-activedescendant', elegido().id)
  })

  it('ninguna fila lleva icono ni hueco: el texto se alinea con la cabecera', () => {
    montar()
    for (const opcion of screen.getAllByRole('option')) {
      expect(opcion.querySelector('svg')).toBeNull()
      expect(opcion.firstElementChild).toHaveClass('paleta-item-titulo')
    }
  })

  it('«Dictar» enseña cómo hablarle a otro con el primer proyecto; sin proyectos, no', () => {
    const comandos = [comando('dictar', { titulo: 'Dictar', atajo: '⌘ derecha' })]
    const { cambiar } = montar({ comandos })
    expect(opciones()).toEqual(['Dictar⌘ derecha'])
    const deProyectos = (...nombres: string[]) =>
      ({ proyectos: nombres.map((nombre) => ({ id: nombre, nombre })) }) as unknown as PropsProyectos
    cambiar({ deProyectos: deProyectos('Tribai', 'Gobia') })
    expect(opciones()).toEqual(['Dictar, o «dile a Tribai…»⌘ derecha'])
    fireEvent.change(campo(), { target: { value: 'dile a' } })
    expect(elegido()).toHaveTextContent('Dictar')
    cambiar({ deProyectos: deProyectos() })
    expect(screen.queryByRole('option')).not.toBeInTheDocument()
  })

  it('las columnas miden lo mismo en todas las filas, sin pasar de un tope', () => {
    const lista = () => screen.getByRole('listbox').style
    const filas = (titulo: string) => [
      comando('a', { titulo, detalle: '~/a', estado: '2 de 5' }),
      comando('b', { titulo: 'Corto', detalle: '~/mas/larga', estado: 'ayer' }),
    ]
    const { cambiar } = montar({ comandos: filas('x'.repeat(40)) })
    expect(lista().getPropertyValue('--ancho-titulo')).toBe('40ch')
    expect(lista().getPropertyValue('--ancho-detalle')).toBe('11ch')
    expect(lista().getPropertyValue('--ancho-estado')).toBe('6ch')
    cambiar({ comandos: filas('x'.repeat(150)) })
    expect(lista().getPropertyValue('--ancho-titulo')).toBe('60ch')
    cambiar({ comandos: filas('x') })
    expect(lista().getPropertyValue('--ancho-titulo')).toBe('30ch')
  })

  it('las flechas dan la vuelta', () => {
    montar({ comandos: [comando('Uno'), comando('Dos')] })
    tecla('ArrowDown')
    expect(elegido()).toHaveTextContent('Dos')
    tecla('ArrowDown')
    expect(elegido()).toHaveTextContent('Uno')
    tecla('ArrowUp')
    expect(elegido()).toHaveTextContent('Dos')
  })

  it('Enter cierra el diálogo antes de ejecutar, para que el foco vuelva primero', () => {
    montar()
    tecla('ArrowDown')
    tecla('Enter')
    expect(orden).toEqual(['dialogo cerrado', 'onCerrar', 'ejecuta Dos'])
  })

  it('el puntero mueve la selección y el clic ejecuta', () => {
    const { props } = montar()
    const dos = screen.getByRole('option', { name: 'Dos' })
    fireEvent.mouseMove(dos)
    expect(elegido()).toBe(dos)
    fireEvent.click(dos)
    expect(props.comandos[1]!.ejecutar).toHaveBeenCalledOnce()
  })

  it('con consulta filtra y vuelve a elegir el primero', () => {
    montar()
    tecla('ArrowDown')
    fireEvent.change(campo(), { target: { value: 'tr' } })
    expect(opciones()).toEqual(['Tres⌘B'])
    expect(elegido()).toHaveTextContent('Tres')
  })

  it('lo que es solo para buscar no sale sin consulta', () => {
    montar({ comandos: [comando('Uno'), comando('Oculto', { soloAlBuscar: true })] })
    expect(opciones()).toEqual(['Uno'])
    fireEvent.change(campo(), { target: { value: 'ocu' } })
    expect(opciones()).toEqual(['Oculto'])
  })

  it('sin resultados lo dice y Enter no hace nada', () => {
    const { props } = montar()
    fireEvent.change(campo(), { target: { value: 'xyz' } })
    expect(screen.getByRole('status')).toHaveTextContent('Sin resultados para «xyz»')
    expect(campo()).toHaveAttribute('aria-expanded', 'false')
    tecla('ArrowDown')
    tecla('Enter')
    expect(props.onCerrar).not.toHaveBeenCalled()
  })

  it('Esc y el clic fuera cierran; el clic dentro no', () => {
    const { props } = montar()
    tecla('Escape')
    expect(props.onCerrar).toHaveBeenCalledTimes(1)
    fireEvent.mouseDown(screen.getByRole('listbox', { hidden: true }))
    expect(props.onCerrar).toHaveBeenCalledTimes(1)
    fireEvent.mouseDown(screen.getByRole('dialog', { hidden: true }))
    expect(props.onCerrar).toHaveBeenCalledTimes(2)
  })

  it('el foco no sale del campo con Tab ni al pulsar en la lista', () => {
    montar()
    for (const shiftKey of [false, true]) {
      const tab = createEvent.keyDown(campo(), { key: 'Tab', shiftKey })
      fireEvent(campo(), tab)
      expect(tab.defaultPrevented).toBe(true)
    }
    const pulsacion = createEvent.mouseDown(screen.getByRole('option', { name: 'Dos' }))
    fireEvent(screen.getByRole('option', { name: 'Dos' }), pulsacion)
    expect(pulsacion.defaultPrevented).toBe(true)
  })

  it('no ejecuta mientras se compone texto con el teclado', () => {
    const { props } = montar()
    tecla('Enter', { isComposing: true })
    expect(props.onCerrar).not.toHaveBeenCalled()
  })

  it('al pasar modo a null cierra y se desmonta; al reabrir empieza limpia', async () => {
    const { cambiar } = montar()
    fireEvent.change(campo(), { target: { value: 'tr' } })
    cambiar({ modo: null })
    await waitFor(() => expect(screen.queryByRole('dialog', { hidden: true })).not.toBeInTheDocument())
    cambiar({ modo: 'comandos' })
    expect(campo()).toHaveValue('')
    expect(screen.getAllByRole('option')).toHaveLength(3)
  })

  it('reabrir durante la salida no la desmonta', async () => {
    const { cambiar } = montar()
    cambiar({ modo: null })
    cambiar({ modo: 'agentes' })
    await act(async () => {})
    expect(screen.getByRole('dialog', { name: 'Abrir agente' })).toBeInTheDocument()
  })
})

describe('selector de agente', () => {
  it('muestra el comando exacto y Enter abre terminal nueva sin modelo', () => {
    const { props } = montar({ modo: 'agentes' })
    expect(opciones()).toEqual(['Claudeclaude', 'Aideraider --no-auto-commits', 'Codexcodex'])
    tecla('Enter')
    expect(props.onAbrirAgente).toHaveBeenCalledExactlyOnceWith(CLAUDE, null, 'foco')
    expect(orden).toEqual(['dialogo cerrado', 'onCerrar'])
  })

  it('⌘Enter abre al lado', () => {
    const { props } = montar({ modo: 'agentes' })
    tecla('ArrowDown')
    tecla('Enter', { metaKey: true })
    expect(props.onAbrirAgente).toHaveBeenCalledExactlyOnceWith(AIDER, null, 'derecha')
  })

  it.each(['ArrowRight', 'Tab'])('%s lleva a los modelos y Enter lanza el elegido', (key) => {
    const { props } = montar({ modo: 'agentes' })
    tecla(key)
    expect(screen.getByRole('dialog', { name: 'Modelo de Claude' })).toBeInTheDocument()
    expect(opciones()).toEqual(['por defecto', 'sonnet', 'opus'])
    expect(campo()).toHaveFocus()
    tecla('ArrowDown')
    tecla('Enter')
    expect(props.onAbrirAgente).toHaveBeenCalledExactlyOnceWith(CLAUDE, 'sonnet', 'foco')
  })

  it('el modelo predeterminado se lanza sin modelo y ⌘Enter también sirve aquí', () => {
    const { props } = montar({ modo: 'agentes' })
    tecla('ArrowRight')
    tecla('Enter', { metaKey: true })
    expect(props.onAbrirAgente).toHaveBeenCalledExactlyOnceWith(CLAUDE, null, 'derecha')
  })

  it.each(['ArrowLeft', 'Escape'])('%s vuelve de los modelos al agente en que estaba', (key) => {
    const { props } = montar({ modo: 'agentes', agentes: [AIDER, CLAUDE] })
    tecla('ArrowDown')
    tecla('ArrowRight')
    tecla(key)
    expect(props.onCerrar).not.toHaveBeenCalled()
    expect(screen.getByRole('dialog', { name: 'Abrir agente' })).toBeInTheDocument()
    expect(elegido()).toHaveTextContent('Claude')
  })

  it('sin bandera o sin modelos no hay segundo paso ni pista', () => {
    montar({ modo: 'agentes' })
    expect(screen.getByRole('button', { name: '→ modelo' })).toBeInTheDocument()
    for (const nombre of ['Aider', 'Codex']) {
      tecla('ArrowDown')
      expect(elegido()).toHaveTextContent(nombre)
      expect(screen.queryByRole('button', { name: '→ modelo' })).not.toBeInTheDocument()
      tecla('ArrowRight')
      expect(screen.getByRole('dialog', { name: 'Abrir agente' })).toBeInTheDocument()
    }
  })

  it('con texto en el campo las flechas laterales mueven el cursor, no el paso', () => {
    montar({ modo: 'agentes' })
    fireEvent.change(campo(), { target: { value: 'cla' } })
    const input = campo() as HTMLInputElement
    input.setSelectionRange(1, 1)
    tecla('ArrowRight')
    expect(screen.getByRole('dialog', { name: 'Abrir agente' })).toBeInTheDocument()
    input.setSelectionRange(3, 3)
    tecla('ArrowRight')
    expect(screen.getByRole('dialog', { name: 'Modelo de Claude' })).toBeInTheDocument()
    fireEvent.change(campo(), { target: { value: 'op' } })
    tecla('ArrowLeft')
    expect(screen.getByRole('dialog', { name: 'Modelo de Claude' })).toBeInTheDocument()
    expect(opciones()).toEqual(['opus'])
  })

  it('las pistas del pie también se pueden pulsar', () => {
    const { props } = montar({ modo: 'agentes' })
    fireEvent.click(screen.getByRole('button', { name: '→ modelo' }))
    fireEvent.click(screen.getByRole('button', { name: '← volver' }))
    fireEvent.click(screen.getByRole('button', { name: '⌘↵ al lado' }))
    expect(props.onAbrirAgente).toHaveBeenCalledExactlyOnceWith(CLAUDE, null, 'derecha')
  })
})

describe('dónde se está', () => {
  it('va en gris antes del cursor, no como texto del campo', () => {
    montar({ modo: 'agentes' })
    const prefijo = () => document.querySelector('.franja-prefijo')
    expect(prefijo()).toHaveTextContent('agente')
    expect(prefijo()!.compareDocumentPosition(campo())).toBe(Node.DOCUMENT_POSITION_FOLLOWING)
    tecla('ArrowRight')
    expect(prefijo()).toHaveTextContent('Claude · modelo')
    expect(campo()).toHaveValue('')
    cleanup()
    montar()
    expect(prefijo()).toBeNull()
  })
})

describe('reanudar agentes', () => {
  const deReanudar = {
    terminales: [
      { id: 'a', nombre: 'Gobia · Claude', comando: 'claude --resume uno' },
      { id: 'b', nombre: 'fi', comando: 'codex resume --last' },
    ],
    onReanudar: vi.fn(),
  }

  it('enseña cada línea que va a ejecutar y no hace nada hasta confirmarlo', () => {
    montar({ modo: 'reanudar', deReanudar })
    expect(opciones()).toEqual(['Reanudar 2 agentes'])
    expect(elegido()).toHaveAccessibleDescription('Gobia · Claude claude --resume uno fi codex resume --last')
    // Ni el ↵ mantenido desde ⌘K, ni el segundo clic de un doble clic, ni ⌘↵.
    tecla('Enter', { repeat: true })
    fireEvent.click(elegido(), { detail: 2 })
    tecla('Enter', { metaKey: true })
    expect(deReanudar.onReanudar).not.toHaveBeenCalled()
    tecla('Enter')
    expect(deReanudar.onReanudar).toHaveBeenCalledExactlyOnceWith(['a', 'b'])
  })

  it('si ya no queda ninguna, lo dice y no confirma nada', () => {
    const vacia = { terminales: [], onReanudar: vi.fn() }
    montar({ modo: 'reanudar', deReanudar: vacia })
    expect(screen.getByRole('option')).toHaveAccessibleName('Reanudar agentes, Ya no queda ninguno por reanudar')
    tecla('Enter')
    expect(vacia.onReanudar).not.toHaveBeenCalled()
  })
})

describe('proyectos', () => {
  const proceso = (id: string, cambios: Partial<ProcesoConfig> = {}): ProcesoConfig => ({
    id,
    nombre: id,
    comando: `correr ${id}`,
    agente: null,
    soloLectura: false,
    ...cambios,
  })
  const VERDE: BucleConfig = {
    id: 'verde',
    nombre: 'Pruebas en verde',
    agente: 'claude',
    encargo: 'Deja en verde\n\tla suite.',
    verificar: 'pnpm test',
    vueltas: 5,
    minutosAgente: 45,
    minutosVerificar: 15,
  }
  const GOBIA: ProyectoConfig = {
    id: 'gobia',
    nombre: 'Gobia',
    carpeta: '~/dev/gobia/',
    procesos: [proceso('agente', { nombre: 'Claude', comando: null, agente: 'claude' }), proceso('dev')],
    bucles: [VERDE],
  }
  const KELSEN: ProyectoConfig = { id: 'kelsen', nombre: 'Kelsen', carpeta: '/k', procesos: [], bucles: [] }

  function abrir(cambios: Partial<PropsProyectos> = {}) {
    const deProyectos: PropsProyectos = {
      proyectos: [GOBIA, KELSEN],
      home: '/Users/x',
      estadoDeProceso: (_, { id }) => (id === 'agente' ? { sesion: 's1', texto: 'te necesita' } : null),
      estadoDeBucle: () => null,
      puedeIniciarBucles: true,
      conInforme: () => false,
      onAbrirProceso: vi.fn(),
      onAbrirTodo: vi.fn(),
      onAbrirCarpeta: vi.fn(),
      onIniciarBucle: vi.fn(),
      ...cambios,
    }
    return { deProyectos, ...montar({ modo: 'proyectos', deProyectos }) }
  }
  const entrar = (fila: string | RegExp) => fireEvent.click(screen.getByRole('option', { name: fila }))
  /** Dentro de un proyecto. */
  function abrirEn(proyecto: string, cambios: Partial<PropsProyectos> = {}) {
    const abierta = abrir(cambios)
    entrar(new RegExp(`^${proyecto}`))
    return abierta
  }
  /** En la confirmación de su bucle. */
  function abrirBucle(cambios: Partial<PropsProyectos> = {}) {
    const abierta = abrirEn('.*Go.*', cambios)
    entrar(/^Bucle: /)
    return abierta
  }
  const dialogo = (name: string) => screen.getByRole('dialog', { name })
  const pie = () => [...document.querySelectorAll('.franja-pie button')].map((boton) => boton.textContent)
  const CONFIRMACION = 'Gobia · bucle «Pruebas en verde»'

  it('lista los proyectos con su carpeta abreviada y cuántos procesos hay abiertos', () => {
    abrir()
    expect(dialogo('Proyectos')).toBeInTheDocument()
    expect(opciones()).toEqual(['Gobia~/dev/gobia1 de 2', 'Kelsen/k'])
    expect(pie()).toEqual(['↵ abrir'])
  })

  it.each(['Enter', 'ArrowRight', 'Tab'])('%s entra al proyecto sin cerrar, y Esc vuelve a él', (key) => {
    const { props } = abrir({ proyectos: [KELSEN, GOBIA] })
    tecla('ArrowDown')
    tecla(key)
    expect(dialogo('Gobia')).toBeInTheDocument()
    expect(opciones()).toEqual([
      'Claudete necesita',
      'devcorrer dev',
      'Terminal en la carpeta',
      'Bucle: Pruebas en verdepnpm test',
      'Abrir todoabre 1 terminal',
    ])
    expect(screen.getByRole('option', { name: 'Claude, te necesita' })).toBeInTheDocument()
    tecla('Escape')
    expect(elegido()).toHaveTextContent('Gobia')
    expect(props.onCerrar).not.toHaveBeenCalled()
  })

  it('↵ abre en el panel con foco y ⌘↵ a la derecha, tras cerrar el diálogo', () => {
    for (const [resto, destino] of [
      [{}, 'foco'],
      [{ metaKey: true }, 'derecha'],
    ] as const) {
      const { deProyectos } = abrirEn('Gobia')
      tecla('Enter', resto)
      expect(deProyectos.onAbrirProceso).toHaveBeenCalledExactlyOnceWith(GOBIA, GOBIA.procesos[0], destino, false)
      expect(orden).toEqual(['dialogo cerrado', 'onCerrar'])
      cleanup()
      orden.length = 0
    }
  })

  it('un agente con informe lo dice en su fila y en el pie; ⌥↵ lo abre sin él', () => {
    const cambios: Partial<PropsProyectos> = {
      estadoDeProceso: () => null,
      conInforme: (_, { id }) => id === 'agente',
    }
    const { deProyectos } = abrirEn('Gobia', cambios)
    expect(opciones().slice(0, 2)).toEqual(['Claudeclaude · con informe', 'devcorrer dev'])
    expect(pie()).toEqual(['↵ abrir', '⌘↵ al lado', '⌥↵ sin informe', '← volver'])
    tecla('ArrowDown')
    expect(pie()).toEqual(['↵ abrir', '⌘↵ al lado', '← volver'])
    tecla('ArrowUp')
    tecla('Enter', { altKey: true })
    expect(deProyectos.onAbrirProceso).toHaveBeenCalledExactlyOnceWith(GOBIA, GOBIA.procesos[0], 'foco', true)
    cleanup()

    const { deProyectos: conClic } = abrirEn('Gobia', cambios)
    fireEvent.click(screen.getByRole('button', { name: '⌥↵ sin informe' }))
    expect(conClic.onAbrirProceso).toHaveBeenCalledExactlyOnceWith(GOBIA, GOBIA.procesos[0], 'foco', true)
  })

  it('un doble ↵ en ⌘P no lo abre todo: solo el primer proceso', () => {
    const { deProyectos } = abrir()
    tecla('Enter')
    tecla('Enter')
    expect(deProyectos.onAbrirTodo).not.toHaveBeenCalled()
    expect(deProyectos.onAbrirProceso).toHaveBeenCalledOnce()
  })

  it('el bucle abierto dice su estado en vez de su verificación', () => {
    abrirEn('Gobia', { estadoDeBucle: () => ({ sesion: 's', texto: 'trabaja' }) })
    expect(opciones()).toContain('Bucle: Pruebas en verdetrabaja')
  })

  it('«Abrir todo» no admite ⌘↵, sobra con un proceso o si ya están todos', () => {
    const { deProyectos } = abrirEn('Gobia')
    tecla('ArrowUp')
    expect(elegido()).toHaveAccessibleName('Abrir todo, abre 1 terminal')
    tecla('Enter', { metaKey: true })
    expect(deProyectos.onAbrirTodo).not.toHaveBeenCalled()
    expect(pie()).toEqual(['↵ abrir', '← volver'])
    tecla('Enter')
    expect(deProyectos.onAbrirTodo).toHaveBeenCalledExactlyOnceWith(GOBIA)
    cleanup()

    abrirEn('Gobia', { proyectos: [{ ...GOBIA, procesos: [proceso('dev')] }] })
    expect(screen.queryByRole('option', { name: /^Abrir todo/ })).not.toBeInTheDocument()
    cleanup()

    abrirEn('Gobia', { estadoDeProceso: () => ({ sesion: 's', texto: 'abierto' }) })
    expect(screen.queryByRole('option', { name: /^Abrir todo/ })).not.toBeInTheDocument()
  })

  it('abre la carpeta en un proyecto sin procesos', () => {
    const { deProyectos } = abrirEn('Kelsen')
    tecla('Enter')
    expect(deProyectos.onAbrirCarpeta).toHaveBeenCalledExactlyOnceWith(KELSEN, 'foco')
  })

  it('un bucle pasa siempre por la confirmación, que muestra lo que hará', () => {
    const { deProyectos, props } = abrirEn('Gobia')
    tecla('ArrowUp')
    tecla('ArrowUp')
    expect(elegido()).toHaveTextContent('Bucle: Pruebas en verde')
    tecla('Enter', { metaKey: true })
    expect(dialogo('Gobia')).toBeInTheDocument()
    tecla('Enter')
    expect(dialogo(CONFIRMACION)).toBeInTheDocument()
    expect(props.onCerrar).not.toHaveBeenCalled()
    expect(opciones()).toEqual(['Iniciar bucle'])
    expect(pie()).toEqual(['↵ iniciar', '⌘↵ al lado', '← volver'])
    expect(document.querySelector('.franja-prefijo')).toHaveTextContent('Gobia · Pruebas en verde')
    expect(elegido()).toHaveAccessibleDescription(
      [
        'Encargo Deja en verde la suite.',
        'Carpeta ~/dev/gobia',
        'Agente Claude · tus permisos',
        'Verificar pnpm test',
        'Límite máx. 5 vueltas · 45 min',
      ].join(' '),
    )
    expect(screen.getByTitle('claude -p --output-format stream-json --verbose')).toHaveTextContent(
      'Claude · tus permisos',
    )

    // Mantener ↵ o hacer doble clic en el paso anterior no lo arranca.
    tecla('Enter', { repeat: true })
    fireEvent.click(elegido(), { detail: 2 })
    expect(deProyectos.onIniciarBucle).not.toHaveBeenCalled()

    tecla('Enter')
    expect(deProyectos.onIniciarBucle).toHaveBeenCalledExactlyOnceWith(GOBIA, VERDE, 'foco')
  })

  it('en la confirmación, ⌘↵ inicia al lado y ← vuelve al bucle', () => {
    const { deProyectos } = abrirBucle()
    expect(dialogo(CONFIRMACION)).toBeInTheDocument()
    tecla('ArrowLeft')
    expect(elegido()).toHaveTextContent('Bucle: Pruebas en verde')
    tecla('ArrowRight')
    tecla('Enter', { metaKey: true })
    expect(deProyectos.onIniciarBucle).toHaveBeenCalledExactlyOnceWith(GOBIA, VERDE, 'derecha')
  })

  it('con un daemon anterior los bucles salen deshabilitados, y no se llega a su confirmación', () => {
    abrirEn('Gobia', { puedeIniciarBucles: false })
    const fila = screen.getByRole('option', {
      name: 'Bucle: Pruebas en verde, Requiere reiniciar el daemon de fi',
    })
    expect(fila).toHaveAttribute('aria-disabled', 'true')
    fireEvent.mouseMove(fila)
    fireEvent.click(fila)
    expect(dialogo('Gobia')).toBeInTheDocument()
    expect(elegido()).toHaveTextContent('Claude')
  })

  it('no abre un proceso ni un bucle cuyo agente ya no está configurado', () => {
    const huerfano = {
      ...GOBIA,
      procesos: [proceso('a', { comando: null, agente: 'ido' })],
      bucles: [{ ...VERDE, agente: 'ido' }],
    }
    abrirBucle({ proyectos: [huerfano] })
    expect(screen.getByRole('option', { name: 'Iniciar bucle' })).toHaveAttribute('aria-disabled', 'true')
    expect(screen.getByText('El agente «ido» ya no está en la configuración')).toBeInTheDocument()
    tecla('Escape')
    expect(screen.getByRole('option', { name: /^a, El agente «ido»/ })).toHaveAttribute('aria-disabled', 'true')
  })

  it('pinta lo del archivo como texto, sin caracteres de formato y recortado', () => {
    const encargo = `<img src=x>\u202e${'a'.repeat(5_000)}`
    const nombre = '<b>Go\u202ebia</b>'
    abrirBucle({ proyectos: [{ ...GOBIA, nombre, bucles: [{ ...VERDE, encargo }] }] })
    expect(dialogo('<b>Gobia</b> · bucle «Pruebas en verde»').querySelector('b, img')).toBeNull()
    const pintado = screen.getByText(/^<img src=x>a+…$/)
    expect(pintado.textContent).toHaveLength(401)
  })

  it('sin proyectos dice qué son y cómo empezar', () => {
    abrir({ proyectos: [] })
    expect(screen.getByRole('status')).toHaveTextContent(
      'Un proyecto es una carpeta con sus agentes, sus comandos y sus pruebas. Entra en la suya con cd',
    )
    expect(screen.queryByRole('button')).not.toBeInTheDocument()
  })

  it('si el proyecto desaparece al recargar la configuración vuelve a la lista', () => {
    const { cambiar, deProyectos } = abrirBucle()
    cambiar({ deProyectos: { ...deProyectos, proyectos: [KELSEN] } })
    expect(dialogo('Proyectos')).toBeInTheDocument()
  })
})
