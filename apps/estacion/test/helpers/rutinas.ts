import type { EntradaBandeja, RutinaVista } from '@estacion/protocol'

export function rutinaVista(cambios: Partial<RutinaVista> = {}): RutinaVista {
  return {
    proyecto: 'gobia',
    rutina: 'runner',
    nombreProyecto: 'Gobia',
    nombre: 'Runner',
    agente: 'Claude',
    comando: 'claude -p --restricted',
    permite: 'leer y buscar en la carpeta',
    carpeta: '/Users/test/gobia',
    encargo: '¿Está frenado?',
    cada: '30m',
    horario: null,
    maximoDiario: 24,
    minutos: 5,
    huella: 'a'.repeat(64),
    activa: false,
    corriendo: false,
    pausa: null,
    ultima: null,
    hoy: 0,
    ...cambios,
  }
}

export function entradaBandeja(cambios: Partial<EntradaBandeja> = {}): EntradaBandeja {
  return {
    id: '00000000000000e1',
    tipo: 'atencion',
    proyecto: 'gobia',
    rutina: 'runner',
    nombreProyecto: 'Gobia',
    nombre: 'Runner',
    frase: 'Está frenado.',
    cuando: 1_000,
    registro: '/Users/test/.fi/rutinas/gobia/runner/x/informe.txt',
    ...cambios,
  }
}
