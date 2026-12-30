# Schemas del protocolo

Los archivos `*.schema.json` de este directorio se generan desde los schemas
Zod de `packages/protocol/src`; no se editan a mano.

- Regenerar: `npm run protocol:schema`
- Verificar sin escribir: `npm run protocol:schema:check`

El gate compara bytes para detectar cualquier cambio de contrato que no haya
actualizado sus artefactos.
