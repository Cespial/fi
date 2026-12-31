import { describe, expect, it } from 'vitest'
import { redactSensitiveText } from '../src/redaction.js'

describe('redacción de lo que el daemon escribe en su registro', () => {
  it('elimina tokens, credenciales por clave y cabeceras Bearer', () => {
    const texto = redactSensitiveText(
      [
        'Authorization: Bearer abcdefghijklmnopqrstuvwxyz',
        'api_key=supersecreto',
        'GITHUB_TOKEN=ghp_abcdefghijklmnopqrstuvwxyz123456',
      ].join('\n'),
    )
    expect(texto).not.toMatch(/supersecreto|ghp_|abcdefghijklmnopqrstuvwxyz/)
    expect(texto).toContain('REDACTADO POR ESTACIÓN')
  })

  it('elimina claves privadas completas', () => {
    expect(redactSensitiveText('antes\n-----BEGIN PRIVATE KEY-----\nabc123\n-----END PRIVATE KEY-----\ndespués')).toBe(
      'antes\n[REDACTADO POR ESTACIÓN]\ndespués',
    )
  })

  it('elimina por valor exacto secretos conocidos del entorno del daemon', () => {
    const environment = {
      AWS_SECRET_ACCESS_KEY: 'aws-value-7f4de248a52b',
      NPM_TOKEN: 'npm-value-f586c4dd4eb1',
      SESSION_COOKIE: 'session-value-e9b58ee163b5',
      DATABASE_URL: 'postgres://estacion:db-pass-73b6@localhost/estacion',
    }
    const redacted = redactSensitiveText(
      [
        `aws=${environment.AWS_SECRET_ACCESS_KEY}`,
        `npm=${environment.NPM_TOKEN}`,
        `cookie=${environment.SESSION_COOKIE}`,
        `db=${environment.DATABASE_URL}`,
      ].join('\n'),
      environment,
    )

    for (const secret of Object.values(environment)) expect(redacted).not.toContain(secret)
    expect(redacted.match(/REDACTADO POR ESTACIÓN/g)).toHaveLength(4)
    expect(redacted).toContain('db=[REDACTADO POR ESTACIÓN]')
  })

  it('amplía asignaciones sensibles y credenciales embebidas en URLs', () => {
    const redacted = redactSensitiveText(
      [
        'SESSION_COOKIE="cookie corto con espacios"',
        "AWS_SECRET_ACCESS_KEY='clave secreta'",
        'DATABASE_URL=postgres://usuario:contraseña@db.example/estacion',
        'falló https://usuario:token@api.example/recurso',
      ].join('\n'),
      {},
    )

    expect(redacted).not.toContain('cookie corto con espacios')
    expect(redacted).not.toContain('clave secreta')
    expect(redacted).not.toContain('usuario:contraseña')
    expect(redacted).not.toContain('usuario:token')
    expect(redacted.match(/REDACTADO POR ESTACIÓN/g)).toHaveLength(4)
  })

  it('no reemplaza valores comunes, cortos ni claves que solo contienen esas letras', () => {
    const environment = {
      AUTH_MODE: 'production',
      KEYBOARD_LAYOUT: 'international',
      MONKEY: 'banana-smoothie',
      SESSION_COOKIE: 'short',
      PUBLIC_URL: 'https://example.com/docs',
    }
    const original = 'production international banana-smoothie short https://example.com/docs'

    expect(redactSensitiveText(original, environment)).toBe(original)
  })

  it('muestra tal cual las referencias a variables y los valores que no son secretos', () => {
    for (const texto of [
      'GH_TOKEN="$TOKEN" gh pr list',
      'API_KEY=${CLAVE} node x.js',
      'curl -H "Authorization: Bearer $TOKEN" https://example.test',
      'sort --key=2 datos.txt',
      'npm config set private=true',
    ]) {
      expect(redactSensitiveText(texto)).toBe(texto)
    }
  })
})
