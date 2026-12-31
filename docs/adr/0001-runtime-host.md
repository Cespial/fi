# ADR-0001: host de runtimes oficiales

Estado: retirada.

> **Retirada el 30-dic-2026.** fi ya no tiene chat propio: los agentes corren con su CLI en una terminal, con sus
> permisos. `AgentHost`, los adapters de Claude y Codex y sus binarios empaquetados salieron del
> producto. Se conserva como registro.

Estado de implementación: transitorio, con corte productivo Codex-first.
`AgentHost` registra, sondea y despacha adapters oficiales con capabilities
validadas. El protocolo portable
`AgentThread -> AgentTurn -> AgentItem -> AgentEvent`, su event store SQLite con
esquema v7 y la selección durable separada de `runtimeId`, `providerId`,
`modelId` y el ID nativo ya existen.

Codex implementa `startAgentTurn()` y entrega `AgentProviderSignal` sin `seq` ni
`timestamp` autoritativos. El host asigna identidades portables, secuencias y
tiempos al confirmar cada mutación. `ChatSession` confirma la transición de
`AgentThread/AgentTurn/AgentItem`, anexa su `AgentEvent` y, cuando existe una
representación honesta para la UI actual, anexa la proyección `ChatEvent` en la
misma transacción SQLite. La asociación del thread nativo y el modelo efectivo
también se valida de forma durable y no permite divergencias silenciosas.

Los deltas de streaming son efímeros: tienen presupuesto y saneamiento, pero no
se escriben como `AgentEvent`. El resultado final y el único terminal del turno
sí son durables. Una solicitud de aprobación y su resolución o cancelación se
confirman junto con el agregado Agent, la auditoría y su proyección legacy. Las
respuestas privadas conocidas por el host se redactan y no forman parte de los
payloads persistidos.

Claude continúa en el camino legacy `startTurn()` sobre `ChatEvent`, mediante el
helper empaquetado. Ningún adapter expone todavía como contrato productivo
independiente `createThread()`, `resumeThread()` o `forkThread()`; `AgentHost`
responde `UNSUPPORTED_OPERATION` en vez de simularlas. Tampoco están completos
el IPC Agent para renderer ni la consulta agregada
`Thread -> Turn -> Item -> Event`; la UI sigue leyendo la proyección legacy.
Por tanto, el corte Codex-first no equivale a una migración end-to-end ni deja
la release lista.

En esta fase `agent_threads` es la autoridad de creación y actualización del
thread. `AgentEvent` empieza en el primer turno; no publica eventos
`thread.created/updated` que obligarían a inventar un `turnId`. Esa familia solo
se añadirá junto con una representación durable que no rompa el orden
`Thread -> Turn`.

## Decisión

El objetivo es que `AgentHost` sea dueño de threads, turns, event store,
workspace, sandbox, aprobaciones y auditoría. Cada integración implementa
`AgentRuntime` y conserva por separado `runtimeId`, `providerId`, `modelId` y el
identificador nativo de sesión. Los adapters traducen el contrato oficial y
publican una matriz de capacidades; no simulan operaciones ausentes.

El orden del corte productivo es Codex app-server, Claude Agent SDK/helper,
OpenCode y finalmente ACP/AG-UI experimental. Versiones de SDK/CLI quedan
fijadas y cada adapter debe superar la misma suite contractual y un canary
aislado.

## Consecuencias

La UI deberá consumir el dominio `Thread -> Turn -> Item`, no payloads crudos
del proveedor. Mientras llega ese IPC y su consulta agregada, `ChatEvent` es
solo una proyección de compatibilidad y no una segunda fuente de verdad.
Incorporar otro modelo compatible con OpenAI no lo convierte en un runtime de
programación. Un fallo contractual deshabilita solo el adapter afectado.

`managed-safe` permanece bloqueado tanto para Claude como para Codex: ninguno
tiene `nativeSandbox` certificado y Codex tampoco garantiza aprobación por
invocación. Esta ADR no autoriza relajar esos descriptors ni publicar una
release antes de completar sus gates de seguridad, empaquetado, canaries y
firma/notarización.
