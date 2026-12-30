import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { execFile } from 'node:child_process'
import { link, mkdtemp, mkdir, readFile, rm, symlink, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { prepareReleaseArchive, validateReleaseArchive, verifyPreparedRelease } from './release-archive-policy.mjs'

const execFileAsync = promisify(execFile)
const temporary = await mkdtemp(join(tmpdir(), 'estacion-release-archive-test-'))
const fixture = join(temporary, 'fixture')
const appContents = join(fixture, 'fi.app', 'Contents')
const validArchive = join(temporary, 'valid.zip')

async function rejects(path, pattern, limits = {}) {
  await assert.rejects(validateReleaseArchive(path, limits), pattern)
}

async function sha256(path) {
  return createHash('sha256')
    .update(await readFile(path))
    .digest('hex')
}

function replaceAllExact(source, from, to) {
  const fromBuffer = Buffer.from(from)
  const toBuffer = Buffer.isBuffer(to) ? to : Buffer.from(to)
  assert.equal(fromBuffer.length, toBuffer.length, `fixture mutation length differs for ${from}`)
  const output = Buffer.from(source)
  let count = 0
  let cursor = 0
  while ((cursor = output.indexOf(fromBuffer, cursor)) >= 0) {
    toBuffer.copy(output, cursor)
    cursor += toBuffer.length
    count += 1
  }
  assert.equal(count, 2, `expected local+central filename occurrences for ${from}`)
  return output
}

async function mutated(name, mutate) {
  const output = join(temporary, `${name}.zip`)
  await writeFile(output, mutate(await readFile(validArchive)))
  return output
}

try {
  await mkdir(appContents, { recursive: true })
  for (const name of ['aaaaaaaa', 'bbbbbbbb', 'AA', 'BB', 'CC', 'DDD', 'EEEEE']) {
    await writeFile(join(appContents, name), `fixture-${name}`)
  }
  await symlink('aaaaaaaa', join(appContents, 'safe-link'))
  await execFileAsync('/usr/bin/zip', ['-qry', '-X', '-y', validArchive, 'fi.app'], { cwd: fixture })
  const valid = await validateReleaseArchive(validArchive)
  assert.equal(valid.entryCount, 10)
  const archiveSymlink = join(temporary, 'archive-symlink.zip')
  await symlink(validArchive, archiveSymlink)
  await assert.rejects(
    prepareReleaseArchive({
      archive: archiveSymlink,
      stage: join(temporary, 'symlink-source-stage'),
      manifestPath: join(temporary, 'symlink-source-manifest.json'),
      expectedArchiveSha256: valid.archiveSha256,
    }),
    /copiarse de forma segura/,
  )
  await assert.rejects(
    prepareReleaseArchive({
      archive: validArchive,
      stage: join(temporary, 'wrong-digest-stage'),
      manifestPath: join(temporary, 'wrong-digest-manifest.json'),
      expectedArchiveSha256: '0'.repeat(64),
    }),
    /SHA-256 del ZIP cambió/,
  )
  const manifestTarget = join(temporary, 'manifest-target')
  const manifestSymlink = join(temporary, 'manifest-symlink.json')
  await writeFile(manifestTarget, 'sentinel')
  await symlink(manifestTarget, manifestSymlink)
  await assert.rejects(
    prepareReleaseArchive({
      archive: validArchive,
      stage: join(temporary, 'manifest-symlink-stage'),
      manifestPath: manifestSymlink,
      expectedArchiveSha256: valid.archiveSha256,
    }),
    /EEXIST|exist/,
  )
  assert.equal(await readFile(manifestTarget, 'utf8'), 'sentinel')
  const stage = join(temporary, 'stage')
  const manifestPath = join(temporary, 'release-archive-manifest.json')
  await prepareReleaseArchive({
    archive: validArchive,
    stage,
    manifestPath,
    expectedArchiveSha256: valid.archiveSha256,
  })
  const manifestSha256 = await sha256(manifestPath)
  await verifyPreparedRelease({
    stage,
    manifestPath,
    expectedArchiveSha256: valid.archiveSha256,
    expectedManifestSha256: manifestSha256,
  })
  const preparedFile = join(stage, 'fi.app', 'Contents', 'aaaaaaaa')
  const hardlink = join(stage, 'fi.app', 'Contents', 'hardlink')
  await link(preparedFile, hardlink)
  await assert.rejects(
    verifyPreparedRelease({
      stage,
      manifestPath,
      expectedArchiveSha256: valid.archiveSha256,
      expectedManifestSha256: manifestSha256,
    }),
    /hardlink/,
  )
  await unlink(hardlink)
  await writeFile(preparedFile, 'tampered')
  await assert.rejects(
    verifyPreparedRelease({
      stage,
      manifestPath,
      expectedArchiveSha256: valid.archiveSha256,
      expectedManifestSha256: manifestSha256,
    }),
    /staging cambió/,
  )
  await writeFile(manifestPath, `${await readFile(manifestPath, 'utf8')} `)
  await assert.rejects(
    verifyPreparedRelease({
      stage,
      manifestPath,
      expectedArchiveSha256: valid.archiveSha256,
      expectedManifestSha256: manifestSha256,
    }),
    /manifest de staging cambió/,
  )

  const safe = 'fi.app/Contents/aaaaaaaa'
  const traversalName = `../evil/${'x'.repeat(Buffer.byteLength(safe) - 8)}`
  const traversalArchive = await mutated('traversal', (bytes) => replaceAllExact(bytes, safe, traversalName))
  await rejects(traversalArchive, /componente inseguro|fuera de fi\.app/)
  const protectedStage = join(temporary, 'protected-stage')
  const protectedSentinel = join(protectedStage, 'sentinel')
  await mkdir(protectedStage)
  await writeFile(protectedSentinel, 'untouched')
  await assert.rejects(
    prepareReleaseArchive({
      archive: traversalArchive,
      stage: protectedStage,
      manifestPath: join(temporary, 'traversal-manifest.json'),
      expectedArchiveSha256: await sha256(traversalArchive),
    }),
    /componente inseguro|fuera de fi\.app/,
  )
  assert.equal(await readFile(protectedSentinel, 'utf8'), 'untouched')
  const absoluteName = `/tmp/${'x'.repeat(Buffer.byteLength(safe) - 5)}`
  await rejects(await mutated('absolute', (bytes) => replaceAllExact(bytes, safe, absoluteName)), /absoluta/)
  const backslashName = safe.replace('/', '\\')
  await rejects(await mutated('backslash', (bytes) => replaceAllExact(bytes, safe, backslashName)), /backslash/)
  const nulName = Buffer.from(safe)
  nulName[10] = 0
  await rejects(await mutated('nul', (bytes) => replaceAllExact(bytes, safe, nulName)), /NUL/)
  const outsideName = safe.replace('fi', 'xx')
  await rejects(await mutated('unexpected-root', (bytes) => replaceAllExact(bytes, safe, outsideName)), /fuera/)

  await rejects(
    await mutated('duplicate', (bytes) =>
      replaceAllExact(bytes, 'fi.app/Contents/bbbbbbbb', 'fi.app/Contents/aaaaaaaa'),
    ),
    /duplicada|colisión/,
  )
  const unicodeCollision = await mutated('unicode-casefold', (bytes) => {
    const upper = replaceAllExact(bytes, 'fi.app/Contents/AA', 'fi.app/Contents/Σ')
    return replaceAllExact(upper, 'fi.app/Contents/BB', 'fi.app/Contents/σ')
  })
  await rejects(unicodeCollision, /duplicada|colisión/)
  const canonicalCollision = await mutated('unicode-nfc-nfd', (bytes) => {
    const nfc = replaceAllExact(bytes, 'fi.app/Contents/CC', 'fi.app/Contents/é')
    return replaceAllExact(nfc, 'fi.app/Contents/DDD', 'fi.app/Contents/é')
  })
  await rejects(canonicalCollision, /duplicada|colisión/)
  const nonCanonicalName = `fi.app/Contents/ạ́`
  await rejects(
    await mutated('unicode-noncanonical', (bytes) => replaceAllExact(bytes, 'fi.app/Contents/EEEEE', nonCanonicalName)),
    /Unicode no canónica/,
  )

  const symlinkFixture = join(temporary, 'symlink-fixture')
  await mkdir(join(symlinkFixture, 'fi.app', 'Contents'), { recursive: true })
  await symlink('../../../outside', join(symlinkFixture, 'fi.app', 'Contents', 'escape'))
  const symlinkArchive = join(temporary, 'symlink-escape.zip')
  await execFileAsync('/usr/bin/zip', ['-qry', '-X', '-y', symlinkArchive, 'fi.app'], { cwd: symlinkFixture })
  await rejects(symlinkArchive, /symlink ZIP inseguro/)

  await rejects(validArchive, /presupuesto expandido/, { expandedBytes: 1 })
  await rejects(validArchive, /ratio de compresión/, { compressionRatio: 0.5 })
  await rejects(validArchive, /fuera de presupuesto/, { entries: 1 })

  const specialArchive = await mutated('special-entry', (bytes) => {
    const output = Buffer.from(bytes)
    const name = Buffer.from(safe)
    const centralName = output.lastIndexOf(name)
    assert.ok(centralName > 46)
    const centralHeader = centralName - 46
    assert.equal(output.readUInt32LE(centralHeader), 0x02014b50)
    output.writeUInt32LE((0o0010644 << 16) >>> 0, centralHeader + 38)
    return output
  })
  await rejects(specialArchive, /tipo ZIP no permitido/)

  console.log(
    'release archive policy: valid/safe symlink accepted; traversal, absolute, NUL, backslash, roots, Unicode/case collisions, external symlink, hardlinks, tampering, budgets and special types rejected',
  )
} finally {
  await rm(temporary, { recursive: true, force: true })
}
