import { describe, expect, it } from 'vitest'
import {
  esUrlSegura,
  normalizarUrlExterna,
  normalizarUrlRendererDesarrollo,
  politicaSeguridadContenido,
} from '../src/shared/url-segura.js'

describe('esUrlSegura', () => {
  it('solo acepta https', () => {
    expect(esUrlSegura('https://ejemplo.co/a?b=1')).toBe(true)
    expect(esUrlSegura('http://ejemplo.co/a')).toBe(false)
  })

  it('rechaza esquemas que ejecutan o leen local', () => {
    expect(esUrlSegura('javascript:alert(1)')).toBe(false)
    expect(esUrlSegura('file:///etc/passwd')).toBe(false)
    expect(esUrlSegura('data:text/html,<script>')).toBe(false)
    expect(esUrlSegura('vscode://file/etc/passwd')).toBe(false)
  })

  it('rechaza lo que no es una URL', () => {
    expect(esUrlSegura('')).toBe(false)
    expect(esUrlSegura('no es una url')).toBe(false)
  })

  it('no se deja engañar por mayúsculas ni espacios delante', () => {
    expect(esUrlSegura('  JavaScript:alert(1)')).toBe(false)
    expect(esUrlSegura('HTTPS://ejemplo.co')).toBe(true)
  })

  it('rechaza credenciales embebidas y devuelve una URL canónica', () => {
    expect(esUrlSegura('https://usuario:secreto@ejemplo.co')).toBe(false)
    expect(normalizarUrlExterna(' HTTPS://EJEMPLO.CO/a ')).toBe('https://ejemplo.co/a')
  })
})

describe('normalizarUrlRendererDesarrollo', () => {
  it('solo acepta loopback literal durante desarrollo', () => {
    expect(normalizarUrlRendererDesarrollo('http://localhost:5173', false)).toBe('http://localhost:5173/')
    expect(normalizarUrlRendererDesarrollo('https://127.0.0.1:5173/a', false)).toBe('https://127.0.0.1:5173/a')
    expect(normalizarUrlRendererDesarrollo('http://[::1]:5173', false)).toBe('http://[::1]:5173/')
    expect(normalizarUrlRendererDesarrollo('https://localhost.evil/app', false)).toBeNull()
    expect(normalizarUrlRendererDesarrollo('https://example.com/app', false)).toBeNull()
  })

  it('ignora la variable en una app empaquetada', () => {
    expect(normalizarUrlRendererDesarrollo('http://localhost:5173', true)).toBeNull()
  })
})

describe('politicaSeguridadContenido', () => {
  it('cierra red y eval en producción', () => {
    const csp = politicaSeguridadContenido(null)
    expect(csp).toContain("default-src 'none'")
    expect(csp).toContain("connect-src 'none'")
    expect(csp).toContain("font-src 'self' data:")
    expect(csp).not.toContain("'unsafe-eval'")
  })

  it('solo abre el websocket de Vite en desarrollo', () => {
    const csp = politicaSeguridadContenido('http://localhost:5173/')
    expect(csp).toContain("connect-src 'self' ws://localhost:5173")
    expect(csp).toContain("script-src 'self' 'unsafe-eval'")
  })
})
