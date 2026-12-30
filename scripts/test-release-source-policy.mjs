import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { verifyReleaseSource } from './release-source-policy.mjs'

const execFileAsync = promisify(execFile)
const gpg = process.env.GPG_EXECUTABLE ?? 'gpg'
// GPG agent usa un Unix socket cuyo límite macOS es corto.
const fixtureRoot = await mkdtemp('/tmp/es-release-source-')

async function run(command, args, options = {}) {
  return execFileAsync(command, args, { maxBuffer: 1024 * 1024, ...options })
}

async function makeSigner(name) {
  const home = join(fixtureRoot, name)
  await import('node:fs/promises').then(({ mkdir }) => mkdir(home))
  await chmod(home, 0o700)
  const identity = `${name} <${name}@estacion.test>`
  await run(gpg, [
    '--batch',
    '--homedir',
    home,
    '--pinentry-mode',
    'loopback',
    '--passphrase',
    '',
    '--quick-generate-key',
    identity,
    'ed25519',
    'sign',
    '1d',
  ])
  const { stdout: listing } = await run(gpg, ['--batch', '--homedir', home, '--with-colons', '--list-keys', identity])
  const fingerprint = listing
    .split('\n')
    .find((line) => line.startsWith('fpr:'))
    ?.split(':')[9]
  assert.match(fingerprint ?? '', /^[0-9A-F]{40}$/)
  const { stdout: publicKey } = await run(gpg, ['--batch', '--homedir', home, '--armor', '--export', fingerprint])
  return { home, fingerprint, publicKey }
}

try {
  const [authorized, unauthorized] = await Promise.all([makeSigner('authorized'), makeSigner('unauthorized')])
  const repository = join(fixtureRoot, 'repository')
  await mkdir(join(repository, 'apps/estacion'), { recursive: true })
  const git = (args, options = {}) => run('/usr/bin/git', ['-C', repository, ...args], options)
  await git(['init', '-b', 'main'])
  await git(['config', 'user.name', 'Release Fixture'])
  await git(['config', 'user.email', 'release-fixture@estacion.test'])
  await writeFile(join(repository, 'apps/estacion/package.json'), '{"name":"@estacion/app","version":"0.1.0"}\n')
  await git(['add', 'apps/estacion/package.json'])
  await git(['commit', '-m', 'fixture release 0.1.0'])
  await git(['update-ref', 'refs/remotes/origin/main', 'HEAD'])

  async function signTag(tag, signer) {
    await git(
      [
        '-c',
        `user.signingkey=${signer.fingerprint}`,
        '-c',
        `gpg.program=${gpg}`,
        '-c',
        'gpg.format=openpgp',
        'tag',
        '--sign',
        tag,
        '--message',
        `fixture ${tag}`,
      ],
      { env: { ...process.env, GNUPGHOME: signer.home } },
    )
  }

  const environment = {
    ...process.env,
    GITHUB_ACTIONS: 'true',
    GITHUB_EVENT_NAME: 'push',
    GITHUB_REF_TYPE: 'tag',
    ESTACION_RELEASE_SIGNER_FINGERPRINT: authorized.fingerprint,
    ESTACION_RELEASE_SIGNER_PUBLIC_KEY_BASE64: Buffer.from(authorized.publicKey).toString('base64'),
  }
  await signTag('v0.1.0', authorized)
  await assert.doesNotReject(
    verifyReleaseSource({
      repositoryRoot: repository,
      environment: { ...environment, GITHUB_REF_NAME: 'v0.1.0' },
      gpgExecutable: gpg,
    }),
  )

  await signTag('v9.9.9', authorized)
  await assert.rejects(
    verifyReleaseSource({
      repositoryRoot: repository,
      environment: { ...environment, GITHUB_REF_NAME: 'v9.9.9' },
      gpgExecutable: gpg,
    }),
    /no coincide exactamente con apps\/estacion\/package\.json \(v0\.1\.0\)/,
  )

  await writeFile(join(repository, 'apps/estacion/package.json'), '{"name":"@estacion/app","version":"0.1.1"}\n')
  await git(['add', 'apps/estacion/package.json'])
  await git(['commit', '-m', 'fixture release 0.1.1'])
  await git(['update-ref', 'refs/remotes/origin/main', 'HEAD'])
  await signTag('v0.1.1', unauthorized)
  await assert.rejects(
    verifyReleaseSource({
      repositoryRoot: repository,
      environment: { ...environment, GITHUB_REF_NAME: 'v0.1.1' },
      gpgExecutable: gpg,
    }),
    /no pertenece al trust root autorizado/,
  )
  console.log('release source policy: versión exacta y firma autorizada aceptadas; divergencias rechazadas')
} finally {
  await rm(fixtureRoot, { recursive: true, force: true })
}
