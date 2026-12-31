# ADR-0002: protocolo local versionado

Estado: aceptado.

Estado de implementación: completo en protocolo 3.17. Están activos el handshake
autenticado, requests/responses, schemas generados, errores tipados, límites,
backpressure, paginado de listas y el canal PTY binario. `kill` es correlacionado
desde 3.6 (`authoritative-ui-commands`): la app no confirma una terminación hasta
recibir la respuesta del daemon. Cada capability se retira al negociar con un
minor anterior.

3.17 cambia la forma de `attempts`: con un peer anterior no se negocia. 3.16 añade `desk` (`peek` y `reply`), aditivo. 3.14 retira el chat propio y todo lo suyo: `chat-*`, `runtime-*`,
`worktree-source-*`, `worktree-diff` y `legacy-quarantine-*`. El major no cambia
porque las terminales se entienden igual en los dos sentidos:

- **App nueva, daemon de 3.13 o antes.** La app no ofrece las capabilities del
  chat, así que no se negocian. Ese daemon difunde aun así sus listas de chats:
  la app las reconoce y no las lee.
- **App de 3.13 o antes, daemon nuevo.** A ese cliente, y solo a él, el daemon le
  negocia `sequenced-chat-replay`, sin la que cortaría la conexión, y contesta
  `chat-list` con una lista vacía, sin la que daría al daemon por dudoso y no
  podría relevarlo. Nada más del chat se negocia ni se entiende.

3.15 añade los intentos en paralelo (`attempts`): un peer anterior no los ve.

## Decisión

El transporte local inicia con `initialize/initialized` y negocia versión
major/minor, builds, token de instalación y capacidades. Control usa requests y
responses correlacionados, errores tipados y validación runtime generada desde
schemas Zod. PTY conserva un canal binario independiente.

Límites iniciales: frame de control 1 MiB, página de 200 items o 512 KiB y cola
por cliente de 8 MiB. Un cliente lento recibe `OVERLOADED`. El flujo PTY añade créditos hasta el callback
de escritura de xterm y fuerza detach/resnapshot si el renderer deja de
confirmar progreso.

## Consecuencias

Una incompatibilidad major bloquea la conexión con un error explícito. fi
no mata ni sustituye automáticamente un daemon incompatible que todavía puede
tener terminales vivas; el supervisor solo relanza después de que el proceso
dueño haya terminado y el lock de instancia quede libre. Schemas exportados y
fixtures versionadas son parte de la API pública y se verifican con duplicados,
reordenamiento y desconexión.
