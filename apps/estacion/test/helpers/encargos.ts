import { huellaDe } from '../../src/main/encargos/huella.js'
import type { Encargo } from '../../src/shared/encargos.js'

export function encargo(cambios: Partial<Encargo> = {}): Encargo {
  return {
    id: 'Tribai/iva.md',
    carpeta: 'Tribai',
    nombre: 'iva.md',
    estado: 'listo',
    firma: '20-1000',
    cuando: 1_000,
    autor: 'Duet',
    titulo: 'Revisa el IVA',
    texto: 'de: Duet\n\nRevisa el IVA\n',
    ocultos: false,
    huella: huellaDe(cambios.texto ?? 'de: Duet\n\nRevisa el IVA\n'),
    ruta: '/Drive/Mi unidad/encargos/Tribai/iva.md',
    ...cambios,
  }
}
