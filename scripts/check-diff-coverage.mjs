import { execFile } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { promisify } from 'node:util'
import { root } from './packaging-paths.mjs'

const execFileAsync = promisify(execFile)
const REQUIRED_PERCENT = 90
const LCOV_PATH = resolve(root, 'dist/coverage/lcov.info')
const SOURCE_PATH = /^(?:apps|packages)\/[^/]+\/src\/.*\.(?:ts|tsx)$/

async function git(args) {
  return (
    await execFileAsync('/usr/bin/git', ['-C', root, ...args], {
      maxBuffer: 64 * 1024 * 1024,
    })
  ).stdout
}

async function resolveBase() {
  const configured = process.env.ESTACION_DIFF_BASE?.trim()
  if (configured && !/^0+$/.test(configured)) {
    try {
      return (await git(['rev-parse', '--verify', `${configured}^{commit}`])).trim()
    } catch {
      throw new Error(`ESTACION_DIFF_BASE no está disponible en el checkout: ${configured}`)
    }
  }
  try {
    return (await git(['rev-parse', '--verify', 'HEAD~1^{commit}'])).trim()
  } catch {
    // Un repositorio con un único commit no tiene HEAD^. El diff del worktree
    // y los archivos untracked siguen siendo comprobables contra HEAD.
    return (await git(['rev-parse', '--verify', 'HEAD^{commit}'])).trim()
  }
}

function addRange(changed, file, start, length) {
  if (!SOURCE_PATH.test(file) || length <= 0) return
  const lines = changed.get(file) ?? new Set()
  for (let line = start; line < start + length; line++) lines.add(line)
  changed.set(file, lines)
}

function parseUnifiedDiff(diff, changed) {
  let file = null
  for (const line of diff.split('\n')) {
    if (line.startsWith('+++ b/')) {
      file = line.slice(6)
      continue
    }
    if (file === null || !line.startsWith('@@ ')) continue
    const match = line.match(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/)
    if (match) addRange(changed, file, Number(match[1]), match[2] === undefined ? 1 : Number(match[2]))
  }
}

async function addUntrackedFiles(changed) {
  const untracked = (await git(['ls-files', '--others', '--exclude-standard', '-z'])).split('\0').filter(Boolean)
  await Promise.all(
    untracked
      .filter((file) => SOURCE_PATH.test(file))
      .map(async (file) => {
        const content = await readFile(resolve(root, file), 'utf8')
        addRange(changed, file, 1, content === '' ? 0 : content.split('\n').length)
      }),
  )
}

function parseLcov(text) {
  const coverage = new Map()
  let current = null
  for (const line of text.split('\n')) {
    if (line.startsWith('SF:')) {
      const absolute = resolve(line.slice(3))
      const relative = absolute.startsWith(`${root}/`) ? absolute.slice(root.length + 1) : null
      current = relative === null ? null : new Map()
      if (relative !== null) coverage.set(relative, current)
    } else if (current !== null && line.startsWith('DA:')) {
      const match = line.match(/^DA:(\d+),(\d+)/)
      if (match) current.set(Number(match[1]), Number(match[2]))
    } else if (line === 'end_of_record') {
      current = null
    }
  }
  return coverage
}

const base = await resolveBase()
const changed = new Map()
parseUnifiedDiff(await git(['diff', '--unified=0', '--no-renames', '--diff-filter=AM', base]), changed)
await addUntrackedFiles(changed)

const coverage = parseLcov(await readFile(LCOV_PATH, 'utf8'))
let executable = 0
let covered = 0
const misses = []

for (const [file, lines] of [...changed].sort(([left], [right]) => left.localeCompare(right))) {
  const measured = coverage.get(file)
  if (measured === undefined) continue
  let fileExecutable = 0
  let fileCovered = 0
  const fileMisses = []
  for (const line of [...lines].sort((left, right) => left - right)) {
    const hits = measured.get(line)
    if (hits === undefined) continue
    executable++
    fileExecutable++
    if (hits > 0) {
      covered++
      fileCovered++
    } else {
      fileMisses.push(line)
      misses.push(`${file}:${line}`)
    }
  }
  if (fileExecutable > 0) {
    const percent = (fileCovered / fileExecutable) * 100
    console.log(`${file}: ${fileCovered}/${fileExecutable} líneas modificadas cubiertas (${percent.toFixed(2)}%)`)
  }
}

if (executable === 0) {
  console.log(`diff coverage: no hay líneas ejecutables modificadas desde ${base}`)
  process.exit(0)
}

const percent = (covered / executable) * 100
console.log(`diff coverage total: ${covered}/${executable} (${percent.toFixed(2)}%; mínimo ${REQUIRED_PERCENT}%)`)
if (percent + Number.EPSILON < REQUIRED_PERCENT) {
  console.error(`líneas modificadas sin cobertura (${misses.length}):\n${misses.slice(0, 200).join('\n')}`)
  if (misses.length > 200) console.error(`… y ${misses.length - 200} más`)
  process.exit(1)
}
