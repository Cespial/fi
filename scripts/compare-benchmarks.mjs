import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'

const baselinePath = resolve(process.argv[2] ?? 'benchmarks/baselines/macos-arm64.json')
const currentPath = resolve(process.argv[3] ?? 'dist/benchmarks/current.json')
const baseline = JSON.parse(await readFile(baselinePath, 'utf8'))
const current = JSON.parse(await readFile(currentPath, 'utf8'))

if (baseline.schemaVersion !== 1 || current.schemaVersion !== 1) throw new Error('schema de benchmark no soportado')
for (const field of ['platform', 'arch']) {
  if (baseline.environment?.[field] !== current.environment?.[field]) {
    throw new Error(`resultados no comparables: environment.${field} cambió`)
  }
}
const baselineNodeMajor = /^v(\d+)/.exec(baseline.environment?.node ?? '')?.[1]
const currentNodeMajor = /^v(\d+)/.exec(current.environment?.node ?? '')?.[1]
if (baselineNodeMajor !== currentNodeMajor) throw new Error('resultados no comparables: cambió el major de Node')

const failures = []

for (const [name, expected] of Object.entries(baseline.metrics ?? {})) {
  const actual = current.metrics?.[name]
  if (!actual) {
    failures.push(`${name}: métrica ausente`)
    continue
  }
  if (expected.unit !== actual.unit || expected.direction !== 'lower' || actual.direction !== 'lower') {
    failures.push(`${name}: contrato de unidad/dirección incompatible`)
    continue
  }
  if (
    ![expected.median, expected.p95, actual.median, actual.p95].every((value) => Number.isFinite(value) && value > 0)
  ) {
    failures.push(`${name}: estadísticas ausentes, no finitas o no positivas`)
    continue
  }
  const thresholds = expected.thresholds ?? baseline.thresholds
  const medianLimit = 1 + (thresholds?.medianRegressionPercent ?? 10) / 100
  const p95Limit = 1 + (thresholds?.p95RegressionPercent ?? 15) / 100
  const medianRatio = actual.median / expected.median
  const p95Ratio = actual.p95 / expected.p95
  const status = medianRatio > medianLimit || p95Ratio > p95Limit ? 'FAIL' : 'PASS'
  console.log(
    `${status} ${name}: median ${actual.median}/${expected.median} (${((medianRatio - 1) * 100).toFixed(1)}%), ` +
      `p95 ${actual.p95}/${expected.p95} (${((p95Ratio - 1) * 100).toFixed(1)}%)`,
  )
  if (status === 'FAIL') failures.push(name)
}

if (baseline.environment.cpu !== current.environment.cpu) {
  console.warn(
    `advertencia: CPU distinta (${baseline.environment.cpu} → ${current.environment.cpu}); interprete el gate con cautela`,
  )
}
if (failures.length > 0) {
  throw new Error(`regresión de benchmark: ${failures.join(', ')}`)
}
