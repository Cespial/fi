import { root } from './packaging-paths.mjs'
import { verifyReleaseSource } from './release-source-policy.mjs'

const repositoryRoot = process.argv[2] ?? root
const tag = process.env.ESTACION_RELEASE_TAG?.trim()
const environment =
  tag === undefined || tag === ''
    ? process.env
    : {
        ...process.env,
        GITHUB_ACTIONS: 'true',
        GITHUB_EVENT_NAME: 'push',
        GITHUB_REF_TYPE: 'tag',
        GITHUB_REF_NAME: tag,
      }
const result = await verifyReleaseSource({ repositoryRoot, environment })
console.log(`source release verificado: ${result.tag} firmado por ${result.signer} sobre origin/main ${result.commit}`)
