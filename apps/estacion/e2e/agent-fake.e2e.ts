import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { expect, type Page, test } from '@playwright/test'
import { launchEstacion } from './helpers/launch-estacion.js'

const execFileAsync = promisify(execFile)

test.describe.configure({ mode: 'serial' })

function chatRow(page: Page, title: string) {
  return page.locator('.lista-chats .sesion').filter({ hasText: title })
}

async function openDraft(page: Page): Promise<void> {
  const draft = page.getByLabel('Nuevo chat de agente')
  if (await draft.isVisible()) return
  await page.getByRole('button', { name: 'Nuevo chat' }).click()
  await expect(draft).toBeVisible()
}

async function createChat(page: Page, prompt: string): Promise<void> {
  await openDraft(page)
  const composer = page.getByPlaceholder('Escribe a tu agente…')
  await composer.fill(prompt)
  await page.getByRole('button', { name: 'Enviar' }).click()
  await expect(chatRow(page, prompt)).toBeVisible()
  await expect(page.getByText(prompt, { exact: true }).last()).toBeVisible()
  await expect(composer).toHaveValue('')
}

test('provider falso: streaming, decisiones, pregunta, interrupt, reconnect/replay y delete', async () => {
  test.setTimeout(120_000)
  const estacion = await launchEstacion({ provider: 'fake', chatPropio: true })
  const { page, projectRoot } = estacion

  try {
    await test.step('arranca sobre Git real con managed-safe certificado solo para E2E', async () => {
      // También con el chat encendido se arranca en una terminal.
      await expect(page.locator('.terminal-host')).toBeVisible()
      await page.getByRole('button', { name: 'Mostrar barra lateral' }).click()
      await openDraft(page)
      await expect(page.getByLabel('Runtime del agente')).toHaveValue('claude-agent-sdk')
      await expect(page.getByLabel('Runtime del agente').locator('option:checked')).toHaveText('E2E Fake Runtime')
      await expect(page.getByLabel('Perfil de seguridad')).toHaveValue('managed-safe')
      await expect(page.getByLabel('Perfil de seguridad').locator('option[value="managed-safe"]')).toBeEnabled()
      await expect(page.locator('.estado-vacio-ruta code')).toHaveText(projectRoot)
    })

    await test.step('streaming real llega antes de una aprobación y allow reanuda el turno', async () => {
      await createChat(page, 'E2E_APPROVE')
      await expect(page.getByText('E2E_STREAM_VISIBLE', { exact: true })).toBeVisible()
      const tool = page.getByRole('region', { name: 'Bash: En curso' })
      await expect(tool).toBeVisible()
      await expect(page.getByRole('group', { name: 'Solicitud de aprobación: Ejecutar acción E2E' })).toBeVisible()
      await page.getByRole('button', { name: 'Permitir una vez' }).click()
      await expect(page.getByText('Solicitud aprobada')).toBeVisible()
      await expect(page.getByRole('region', { name: 'Bash: Completada' })).toHaveCount(1)
      await expect(page.getByRole('region', { name: 'Bash: En curso' })).toHaveCount(0)
      const respuesta = page.getByText('E2E_APPROVAL_ALLOWED', { exact: true })
      await expect(respuesta).toBeVisible()
      await expect(respuesta).toHaveCSS('user-select', 'text')

      const { stdout } = await execFileAsync('/usr/bin/git', ['-C', projectRoot, 'worktree', 'list', '--porcelain'])
      expect(stdout).toContain('refs/heads/estacion/')
    })

    await test.step('deny no se convierte en permiso y queda representado como denegación', async () => {
      await createChat(page, 'E2E_DENY')
      await expect(page.getByRole('group', { name: 'Solicitud de aprobación: Ejecutar acción E2E' })).toBeVisible()
      await page.getByRole('button', { name: 'Denegar' }).click()
      await expect(page.getByText('Solicitud denegada')).toBeVisible()
      await expect(page.getByRole('region', { name: 'Bash: Denegada' })).toBeVisible()
      await expect(page.getByText('E2E_APPROVAL_DENIED', { exact: true })).toBeVisible()
    })

    await test.step('AskUserQuestion entrega una respuesta privada sin volverla parte del transcript', async () => {
      await createChat(page, 'E2E_QUESTION')
      await expect(page.getByText('¿Qué color prefieres?')).toBeVisible()
      await page.getByLabel('Respuesta privada').fill('magenta-secreto-e2e')
      await page.getByRole('button', { name: 'Responder' }).click()
      await expect(page.getByText('Solicitud respondida')).toBeVisible()
      await expect(page.getByRole('region', { name: 'AskUserQuestion: Respondida' })).toBeVisible()
      await expect(page.getByText('E2E_QUESTION_ANSWERED', { exact: true })).toBeVisible()
      await expect(page.getByText('magenta-secreto-e2e')).toHaveCount(0)
    })

    await test.step('interrupt aborta el iterador y devuelve el composer a waiting', async () => {
      await createChat(page, 'E2E_INTERRUPT')
      await expect(page.getByText('E2E_INTERRUPT_STREAMING', { exact: true })).toBeVisible()
      await page.getByRole('button', { name: 'Detener' }).click()
      await expect(page.getByRole('button', { name: 'Enviar' })).toBeVisible()
      await expect(page.getByText('E2E_STREAM_FINAL')).toHaveCount(0)
    })

    await test.step('un crash real del daemon se recupera y el renderer repone el transcript durable', async () => {
      await estacion.crashDaemon()
      await expect
        .poll(async () =>
          page.evaluate(async () => {
            try {
              const api = (
                window as unknown as {
                  estacion: { runtimeList: () => Promise<Array<{ displayName: string }>> }
                }
              ).estacion
              return (await api.runtimeList())[0]?.displayName ?? null
            } catch {
              return null
            }
          }),
        )
        .toBe('E2E Fake Runtime')

      await page.reload({ waitUntil: 'domcontentloaded' })
      await expect(chatRow(page, 'E2E_APPROVE')).toBeVisible()
      await chatRow(page, 'E2E_APPROVE').click()
      await expect(page.getByText('E2E_APPROVAL_ALLOWED', { exact: true })).toBeVisible()
      await chatRow(page, 'E2E_QUESTION').click()
      await expect(page.getByText('E2E_QUESTION_ANSWERED', { exact: true })).toBeVisible()
      await expect(page.getByText('magenta-secreto-e2e')).toHaveCount(0)
    })

    await test.step('borrar durante streaming aborta, purga el chat y conserva worktree/código', async () => {
      await createChat(page, 'E2E_DELETE')
      await expect(page.getByText('E2E_DELETE_STREAMING', { exact: true })).toBeVisible()
      const row = chatRow(page, 'E2E_DELETE')
      page.once('dialog', async (dialog) => {
        expect(dialog.type()).toBe('confirm')
        expect(dialog.message()).toContain('El código, la rama y el worktree se conservarán.')
        await dialog.accept()
      })
      await row.hover()
      await row.getByTitle('Borrar el chat').click()
      await expect(row).toHaveCount(0)

      const { stdout } = await execFileAsync('/usr/bin/git', ['-C', projectRoot, 'worktree', 'list', '--porcelain'])
      expect(stdout).toContain('e2e-delete')
    })

    const exitCode = await estacion.close()
    expect(exitCode).toBe(0)
  } finally {
    await estacion.close()
  }
})
