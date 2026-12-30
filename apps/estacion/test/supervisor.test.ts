import { describe, expect, it, vi } from 'vitest'
import { crearSupervisor } from '../src/main/supervisor.js'

function reloj() {
  const esperas: number[] = []
  return {
    esperas,
    esperar: async (ms: number) => {
      esperas.push(ms)
    },
  }
}

describe('crearSupervisor', () => {
  it('relanza cuando el demonio se cae', async () => {
    const relanzar = vi.fn(async () => '/tmp/sock')
    const { esperar } = reloj()
    const supervisor = crearSupervisor({ relanzar, esperar })
    supervisor.caido()
    await vi.waitFor(() => {
      expect(relanzar).toHaveBeenCalledTimes(1)
    })
    supervisor.dispose()
  })

  it('no lanza dos veces por dos caídas seguidas', async () => {
    let resolver: (v: string) => void = () => {}
    const relanzar = vi.fn(
      () =>
        new Promise<string>((r) => {
          resolver = r
        }),
    )
    const { esperar } = reloj()
    const supervisor = crearSupervisor({ relanzar, esperar })
    supervisor.caido()
    supervisor.caido()
    supervisor.caido()
    expect(relanzar).toHaveBeenCalledTimes(1)
    resolver('/tmp/sock')
    supervisor.dispose()
  })

  it('espera cada vez más entre intentos fallidos', async () => {
    const relanzar = vi.fn(async () => {
      throw new Error('no arranca')
    })
    const { esperas, esperar } = reloj()
    const supervisor = crearSupervisor({ relanzar, esperar, maxIntentos: 4 })
    supervisor.caido()
    await vi.waitFor(() => {
      expect(relanzar).toHaveBeenCalledTimes(4)
    })
    expect(esperas).toEqual([500, 1000, 2000])
    supervisor.dispose()
  })

  it('se rinde tras maxIntentos y no sigue intentando', async () => {
    const relanzar = vi.fn(async () => {
      throw new Error('no arranca')
    })
    const { esperar } = reloj()
    const supervisor = crearSupervisor({ relanzar, esperar, maxIntentos: 2 })
    supervisor.caido()
    await vi.waitFor(() => {
      expect(relanzar).toHaveBeenCalledTimes(2)
    })
    // Se espera por la condición que importa (el techo ya se alcanzó), no por
    // un reloj: una caída nueva, con el presupuesto agotado, no debe lanzar
    // otra tanda.
    supervisor.caido()
    expect(relanzar).toHaveBeenCalledTimes(2)
    supervisor.dispose()
  })

  it('recuperado() devuelve el presupuesto de intentos', async () => {
    const relanzar = vi.fn(async () => {
      throw new Error('no arranca')
    })
    const { esperar } = reloj()
    const supervisor = crearSupervisor({ relanzar, esperar, maxIntentos: 2 })
    supervisor.caido()
    await vi.waitFor(() => {
      expect(relanzar).toHaveBeenCalledTimes(2)
    })
    supervisor.recuperado()
    supervisor.caido()
    await vi.waitFor(() => {
      expect(relanzar).toHaveBeenCalledTimes(4)
    })
    supervisor.dispose()
  })
})
