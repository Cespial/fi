import type { EncargoVista, IntentoVista, PlanDeIntentos } from '@estacion/protocol'

export const MARCA = 'a1'.repeat(32)
export const COMMIT = 'c0ffee'.padEnd(40, '0')

export function intentoVista(cambios: Partial<IntentoVista> = {}): IntentoVista {
  return {
    id: 'aaaaaaaaaaaaaaaa',
    agente: { id: 'claude', nombre: 'Claude' },
    rama: 'fi/2026-12-30-arregla-la-suma-claude',
    repo: '/Users/test/.fi/intentos/medidas/aaaaaaaaaaaaaaaa.git',
    estado: 'terminado',
    sesion: '4444444444444444',
    vuelta: 3,
    fin: 'verde',
    ms: 6 * 60_000,
    commit: COMMIT,
    archivos: 4,
    binarios: 0,
    mas: 120,
    menos: 31,
    ignorados: 0,
    verificado: true,
    tocoPruebas: false,
    tocoDependencias: false,
    aparte: 0,
    marca: MARCA,
    unido: false,
    nota: null,
    ...cambios,
  }
}

export function encargoVista(cambios: Partial<EncargoVista> = {}): EncargoVista {
  return {
    id: 'eeeeeeeeeeeeeeee',
    proyecto: 'web',
    nombreProyecto: 'Sitio web',
    carpeta: '/Users/test/web',
    base: 'ba5e'.padEnd(40, '0'),
    titulo: 'Arregla la suma',
    cuando: 1,
    vueltas: 5,
    listo: 2,
    visto: false,
    intentos: [
      intentoVista(),
      intentoVista({
        id: 'bbbbbbbbbbbbbbbb',
        repo: '/Users/test/.fi/intentos/medidas/bbbbbbbbbbbbbbbb.git',
        verificado: false,
        tocoPruebas: true,
        agente: { id: 'codex', nombre: 'Codex' },
        rama: 'fi/2026-12-30-arregla-la-suma-codex',
        sesion: '5555555555555555',
        vuelta: 5,
        fin: 'vueltas',
        ms: 11 * 60_000,
        archivos: 9,
        mas: 410,
        menos: 88,
      }),
    ],
    ...cambios,
  }
}

export function planDeIntentos(cambios: Partial<PlanDeIntentos> = {}): PlanDeIntentos {
  return {
    huella: 'f'.repeat(64),
    agentes: [
      { id: 'claude', nombre: 'Claude', comando: 'claude -p' },
      { id: 'codex', nombre: 'Codex', comando: 'codex exec -' },
    ],
    commit: COMMIT,
    rama: 'main',
    sinGuardar: false,
    preparar: null,
    verificar: 'npm test',
    vueltas: 5,
    minutosAgente: 45,
    libres: 3,
    ...cambios,
  }
}
