/**
 * Corre DENTRO de una terminal de fi: envía consultas y secuencias y deja en
 * JSON lo que la terminal contestó. Uso: `node conformidad.mjs <escena>`.
 */
import { writeFileSync } from 'node:fs'
import { setTimeout as esperar } from 'node:timers/promises'

const ESC = '\x1b'
const DA1 = `${ESC}[c`
// eslint-disable-next-line no-control-regex -- es la respuesta de un terminal.
const RESPUESTA_DA1 = /\x1b\[\?[\d;]*c/

let recibido = ''
let avisar = () => {}
process.stdin.setRawMode(true)
process.stdin.on('data', (datos) => {
  // Con el modo 1004 puesto llegan también avisos de foco, que no responden a nada.
  recibido = (recibido + datos.toString('latin1')).replaceAll(`${ESC}[I`, '').replaceAll(`${ESC}[O`, '')
  avisar()
})

/** Contesta en orden: lo que llegue antes del DA1 responde a `secuencia`; si no llega nada, no la entiende. */
async function preguntar(secuencia) {
  recibido = ''
  process.stdout.write(secuencia + DA1)
  for (;;) {
    const fin = RESPUESTA_DA1.exec(recibido)
    if (fin !== null) return recibido.slice(0, fin.index)
    await new Promise((resolver) => (avisar = resolver))
  }
}

async function tecla(esperada) {
  recibido = ''
  while (!recibido.includes(esperada)) await new Promise((resolver) => (avisar = resolver))
}

const guardar = (nombre, datos) => writeFileSync(`${nombre}.json`, JSON.stringify(datos))

const MODOS = [25, 1000, 1002, 1004, 1006, 1049, 2004, 2026]
const modo = async (numero) => (await preguntar(`${ESC}[?${numero}$p`)).slice(ESC.length)
async function modos() {
  const estado = {}
  for (const numero of MODOS) estado[numero] = await modo(numero)
  return estado
}

const ANCHOS = {
  'tilde compuesta': 'ñ',
  'tilde combinada': 'n\u0303',
  'chino, japonés': '東',
  coreano: '한',
  marco: '─',
  'emoji del plano básico': '✅',
  'emoji simple': '😀',
  'emoji con tono de piel': '👍🏽',
  'emoji con ZWJ': '👩‍💻',
  bandera: '🇨🇴',
  'selector de emoji (VS16)': '❤️',
  'selector de texto (VS15)': '☁︎',
}

const ESCENAS = {
  async consultas() {
    recibido = ''
    process.stdout.write(DA1)
    while (!RESPUESTA_DA1.test(recibido)) await new Promise((resolver) => (avisar = resolver))
    const contesta = {
      DA1: recibido,
      DA2: await preguntar(`${ESC}[>c`),
      DSR: await preguntar(`${ESC}[5n`),
      CPR: await preguntar(`${ESC}[7;13H${ESC}[6n`),
      'teclado de Kitty': await preguntar(`${ESC}[?u`),
      XTVERSION: await preguntar(`${ESC}[>q`),
      'fondo (OSC 11)': await preguntar(`${ESC}]11;?${ESC}\\`),
    }
    const apagados = await modos()
    const encendidos = {}
    for (const numero of MODOS) {
      process.stdout.write(`${ESC}[?${numero}${numero === 25 ? 'l' : 'h'}`)
      encendidos[numero] = await modo(numero)
      process.stdout.write(`${ESC}[?${numero}${numero === 25 ? 'h' : 'l'}`)
    }
    const anchos = {}
    for (const [nombre, texto] of Object.entries(ANCHOS)) {
      const posicion = await preguntar(`\r${ESC}[K${texto}${ESC}[6n`)
      anchos[nombre] = Number(/;(\d+)R/.exec(posicion)?.[1]) - 1
    }
    process.stdout.write(`${ESC}[2J${ESC}[H`)
    guardar('consultas', { contesta, apagados, encendidos, anchos })
  },

  /** Una TUI a pantalla completa, viva: es lo que hay al cerrar y reabrir fi. */
  async alternativa() {
    const pantalla = [
      `${ESC}[?1049h${ESC}[2J${ESC}[H`,
      ...Array.from({ length: 8 }, (_, i) => `${ESC}[${i + 1};1Hfila ${i + 1}`),
      // Región 3–6: sube una (sale «fila 3»), y luego inserta y borra líneas dentro de ella.
      `${ESC}[3;6r${ESC}[6;1H\nentra por abajo`,
      `${ESC}[3;1H${ESC}[Linsertada${ESC}[5;1H${ESC}[M`,
      // Fuera de la región: insertar, borrar y limpiar caracteres.
      `${ESC}[7;1H${ESC}[2@>>${ESC}[8;1H${ESC}[2P${ESC}[8;4H${ESC}[1X`,
      `${ESC}[10;1H${ESC}[38;5;208m256${ESC}[0m ${ESC}[38;2;1;2;3;48;2;250;240;230mreal${ESC}[0m `,
      `${ESC}[1;3;4;7;9mtodo${ESC}[0m ${ESC}[2mtenue${ESC}[0m`,
      `${ESC}[11;1H${ESC}]8;;https://example.com/fi${ESC}\\enlace${ESC}]8;;${ESC}\\`,
      `${ESC}[12;1H${Object.values(ANCHOS).join('|')}|`,
      `${ESC}]0;conformidad${ESC}\\`,
      `${ESC}[?2004h${ESC}[?1004h${ESC}[?1002h${ESC}[?1006h${ESC}[?25l${ESC}[5;4H`,
    ]
    const estado = async () => ({
      modos: await modos(),
      margenes: await preguntar(`${ESC}P$qr${ESC}\\`),
      cursor: await preguntar(`${ESC}[6n`),
    })
    process.stdout.write(pantalla.join(''))
    guardar('antes', await estado())
    await tecla('p')
    guardar('despues', await estado())
    await tecla('q')
    process.stdout.write(
      `${ESC}[r${ESC}[?2004l${ESC}[?1004l${ESC}[?1002l${ESC}[?1006l${ESC}[?25h${ESC}[?1049l${ESC}[6 q`,
    )
    guardar('fin', await modos())
  },

  /** Fotogramas escritos a trozos, con y sin salida sincronizada; el número va arriba y abajo. */
  async sincronizada() {
    const fotogramas = async (abre, cierra, relleno) => {
      for (let i = 1; i <= 15; i++) {
        const numero = String(i).padStart(3, '0')
        process.stdout.write(`${abre}${ESC}[H${numero}`)
        await esperar(25)
        // Más de lo que fi entrega de una vez al visor.
        process.stdout.write(`${ESC}[2;1H${relleno}${ESC}[4;1H${numero}${cierra}`)
        await esperar(25)
      }
    }
    process.stdout.write(`${ESC}[2J${ESC}[H000${ESC}[4;1H000`)
    await preguntar('')
    guardar('lista', true)
    await tecla('1')
    await fotogramas('', '', '')
    await preguntar('')
    guardar('sin', true)
    await tecla('2')
    await fotogramas(`${ESC}[?2026h`, `${ESC}[?2026l`, `${ESC}[31mx${ESC}[0m\b`.repeat(8_000))
    await preguntar('')
    guardar('con', true)
    // Un programa que muere a mitad de fotograma no puede dejar la terminal congelada.
    await tecla('3')
    process.stdout.write(`${ESC}[?2026h${ESC}[H999${ESC}[4;1H999`)
    await preguntar('')
    guardar('abierta', true)
    await tecla('q')
    process.stdout.write(`${ESC}[2J${ESC}[H`)
  },

  /** Cada fotograma se cierra y el siguiente se abre en la misma escritura: siempre hay uno abierto. */
  async encadenada() {
    process.stdout.write(`${ESC}[2J${ESC}[?2026h${ESC}[H000`)
    await tecla('1')
    const fin = Date.now() + 1_500
    let ultimo = '000'
    for (let i = 1; Date.now() < fin; i++) {
      const [este, siguiente] = [i - 1, i].map((n) => String(n).padStart(3, '0'))
      process.stdout.write(`${ESC}[4;1H${este}${ESC}[?2026l${ESC}[?2026h${ESC}[H${siguiente}`)
      ultimo = siguiente
      await esperar(4)
    }
    process.stdout.write(`${ESC}[4;1H${ultimo}${ESC}[?2026l`)
    guardar('encadenada', true)
    await tecla('q')
  },
}

await ESCENAS[process.argv[2]]()
process.exit(0)
