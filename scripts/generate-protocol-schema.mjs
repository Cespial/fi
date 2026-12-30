import { build } from 'esbuild'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = dirname(dirname(fileURLToPath(import.meta.url)))
const outputDir = join(root, 'packages', 'protocol', 'schema')
const check = process.argv.includes('--check')

const source = `
import { z } from 'zod'
import { chatEventSchema, chatInfoSchema } from './packages/protocol/src/chat.ts'
import { clientMessageSchema, serverMessageSchema } from './packages/protocol/src/messages.ts'
import {
  agentEventSchema,
  agentItemSchema,
  agentThreadSchema,
  agentTurnSchema,
  runtimeDescriptorSchema,
  runtimeProbeSchema,
} from './packages/protocol/src/runtime.ts'
import { worktreeDiffReviewSchema, worktreeSourceInspectionSchema } from './packages/protocol/src/worktree.ts'

const definitions = {
  'client-message': clientMessageSchema,
  'server-message': serverMessageSchema,
  'chat-event': chatEventSchema,
  'chat-info': chatInfoSchema,
  'agent-event': agentEventSchema,
  'agent-item': agentItemSchema,
  'agent-thread': agentThreadSchema,
  'agent-turn': agentTurnSchema,
  'runtime-descriptor': runtimeDescriptorSchema,
  'runtime-probe': runtimeProbeSchema,
  'worktree-diff': worktreeDiffReviewSchema,
  'worktree-source-inspection': worktreeSourceInspectionSchema,
}

export const schemas = Object.fromEntries(
  Object.entries(definitions).map(([name, schema]) => [
    name,
    { ...z.toJSONSchema(schema, { target: 'draft-2020-12', io: 'input' }), $id: 'https://estacion.local/schema/' + name + '.schema.json' },
  ]),
)
`

const bundle = await build({
  stdin: { contents: source, loader: 'ts', resolveDir: root, sourcefile: 'protocol-schema-entry.ts' },
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  write: false,
  logLevel: 'silent',
})
const encoded = Buffer.from(bundle.outputFiles[0].contents).toString('base64')
const { schemas } = await import(`data:text/javascript;base64,${encoded}`)

await mkdir(outputDir, { recursive: true, mode: 0o755 })
const stale = []
for (const [name, schema] of Object.entries(schemas).sort(([left], [right]) => left.localeCompare(right))) {
  const path = join(outputDir, `${name}.schema.json`)
  const expected = `${JSON.stringify(schema, null, 2)}\n`
  if (check) {
    const current = await readFile(path, 'utf8').catch(() => '')
    if (current !== expected) stale.push(path)
  } else {
    await writeFile(path, expected, { encoding: 'utf8', mode: 0o644 })
  }
}

if (stale.length > 0) {
  console.error(`JSON Schema desactualizado:\n${stale.join('\n')}\nEjecuta npm run protocol:schema.`)
  process.exitCode = 1
}
