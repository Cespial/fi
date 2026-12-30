import { describe, expect, it } from 'vitest'
import { comandoDeAgente, lanzamientoDeComando, lanzamientoEnCurso } from '../src/renderer/agentes.js'
import { AGENTES_POR_DEFECTO, type AgenteConfig } from '../src/shared/config-tipos.js'

function agente(cambios: Partial<AgenteConfig> = {}): AgenteConfig {
  return {
    id: 'claude',
    nombre: 'Claude',
    comando: 'claude',
    argumentos: [],
    flagModelo: '--model',
    modelos: ['sonnet', 'opus'],
    integracion: 'claude',
    bucle: null,
    ...cambios,
  }
}

describe('comandoDeAgente', () => {
  it('sin modelo ejecuta el comando a secas', () => {
    expect(comandoDeAgente(agente(), null)).toBe('claude')
  })

  it('añade argumentos y luego la bandera de modelo', () => {
    expect(comandoDeAgente(agente({ argumentos: ['--verbose', '-c'] }), 'sonnet')).toBe(
      'claude --verbose -c --model sonnet',
    )
  })

  it('omite el modelo si el agente no declara bandera', () => {
    expect(comandoDeAgente(agente({ flagModelo: null }), 'sonnet')).toBe('claude')
  })

  it('entrecomilla solo las partes con caracteres fuera de la lista segura', () => {
    expect(comandoDeAgente(agente({ argumentos: ['a b', '$(id)', 'x=1', '/tmp/a@b:c%d+e'] }), null)).toBe(
      "claude 'a b' '$(id)' x=1 /tmp/a@b:c%d+e",
    )
  })

  it('deja el ~/ inicial fuera de las comillas para que el shell lo expanda', () => {
    const de = (comando: string) => comandoDeAgente(agente({ comando, argumentos: ['~/a b', 'x/~/y', '~otro'] }), null)
    expect(de('~/bin/x')).toBe("~/bin/x ~/'a b' 'x/~/y' '~otro'")
    expect(de('~/mi carpeta/x')).toMatch(/^~\/'mi carpeta\/x' /)
    expect(de('~/$(id)')).toMatch(/^~\/'\$\(id\)' /)
    expect(de('~/')).toMatch(/^~\/ /)
  })

  it('escapa las comillas simples sin dejar salir de la cadena', () => {
    expect(comandoDeAgente(agente({ argumentos: ["it's; id"] }), null)).toBe("claude 'it'\\''s; id'")
  })
})

describe('integración', () => {
  const cca = agente({ comando: 'cca', argumentos: ['auto'] })
  const codex = agente({ id: 'codex', comando: 'codex', integracion: 'codex' })

  it('no aparece en la línea: la añade la terminal', () => {
    expect(comandoDeAgente(cca, 'opus')).toBe('cca auto --model opus')
    expect(comandoDeAgente(codex, null)).toBe('codex')
  })

  it('remoto sí se ve en la línea, delante del modelo, y así se reconoce', () => {
    const remoto = { ...cca, remoto: true }
    expect(comandoDeAgente(remoto, 'opus')).toBe('cca auto --remote-control --model opus')
    expect(lanzamientoDeComando('cca auto --remote-control', [remoto])).toEqual({ agente: remoto, modelo: null })
    expect(comandoDeAgente({ ...codex, remoto: true }, null)).toBe('codex')
  })

  it.each([
    ['cca auto', cca, null],
    ['cca auto --settings "$FI_CLAUDE_SETTINGS"', cca, null],
    ['cca auto --model opus --settings "$FI_CLAUDE_SETTINGS"', cca, 'opus'],
    [
      'codex -c tui.notifications=true -c tui.notification_method=osc9 -c tui.notification_condition=always',
      codex,
      null,
    ],
  ])('reconoce la forma corta y la que fi escribía antes: %s', (command, elegido, modelo) => {
    expect(lanzamientoDeComando(command, [cca, codex])).toEqual({ agente: elegido, modelo })
  })

  it('no reconoce los ajustes propios del usuario', () => {
    expect(lanzamientoDeComando('cca auto --settings otro.json', [cca])).toBeNull()
  })
})

describe('lanzamientoDeComando', () => {
  const claude = agente()
  const aider = agente({ id: 'aider', nombre: 'Aider', comando: 'aider', flagModelo: null, modelos: ['ignorado'] })
  const agentes = [claude, aider]

  it('reconoce lo que fi construye, con modelo y sin él', () => {
    expect(lanzamientoDeComando('claude', agentes)).toEqual({ agente: claude, modelo: null })
    expect(lanzamientoDeComando('claude --model opus', agentes)).toEqual({ agente: claude, modelo: 'opus' })
    expect(lanzamientoDeComando('aider', agentes)).toEqual({ agente: aider, modelo: null })
  })

  it('no interpreta comandos ajenos ni modelos que no estén configurados', () => {
    for (const comando of [null, '', 'claude ', 'claude --resume', 'claude --model haiku', 'aider --model ignorado']) {
      expect(lanzamientoDeComando(comando, agentes)).toBeNull()
    }
  })

  it('reconoce los tres agentes por defecto', () => {
    for (const porDefecto of AGENTES_POR_DEFECTO) {
      expect(lanzamientoDeComando(comandoDeAgente(porDefecto, null), AGENTES_POR_DEFECTO)?.agente).toBe(porDefecto)
    }
  })
})

describe('lanzamientoEnCurso', () => {
  const claude = agente()
  const aqui = { agente: claude, modelo: 'opus', cerrados: 2 }

  it('sigue hasta que termina un comando más, aunque aún se vea el prompt', () => {
    expect(lanzamientoEnCurso(null, [claude], aqui, 2)).toBe(aqui)
    expect(lanzamientoEnCurso(null, [claude], aqui, 3)).toBeNull()
  })

  it('la terminal abierta con un agente deja de serlo tras su primer comando', () => {
    expect(lanzamientoEnCurso('claude', [claude], undefined, 0)?.agente).toBe(claude)
    expect(lanzamientoEnCurso('claude', [claude], undefined, 1)).toBeNull()
    expect(lanzamientoEnCurso('claude', [claude], { ...aqui, cerrados: 1 }, 1)?.modelo).toBe('opus')
  })
})
