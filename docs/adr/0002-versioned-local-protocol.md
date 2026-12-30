# ADR-0002: protocolo local versionado

Estado: aceptado.

Estado de implementación: sustancialmente completo en protocolo 3.7. Están
activos el handshake autenticado, requests/responses, schemas generados,
errores tipados, `seq`, límites, backpressure, paginado de listas y el canal PTY
binario. Cada conexión mantiene como máximo una suscripción de chat identificada
por `subscriptionId`; el daemon solo difunde su replay y eventos vivos a esa
suscripción. La apertura inicial usa un tail autoritativo acotado y el historial
anterior se solicita por páginas independientes, sin reconstruir todo el chat en
memoria. Sigue pendiente virtualizar la ventana React y conservar una cache LRU
de páginas para evitar releerlas al navegar repetidamente.

La revisión de worktrees se negocia desde 3.4. La acción explícita
`worktree-source-init` se añadió en 3.5: un peer 3.4 conserva inspect/diff, pero
no puede inicializar un repositorio. Inicializar solo crea `.git`; un árbol sin
Git devuelve `NOT_A_GIT_REPOSITORY`, mientras un repositorio sin primer commit
devuelve `WORKTREE_EMPTY_REPOSITORY`; nunca recibe un commit o una identidad
inventados por fi.

Los comandos de UI con resultado material (`chat-input` y `pty-kill`) son
correlacionados desde 3.6 mediante `authoritative-ui-commands`: el cliente no
limpia un borrador ni confirma una terminación hasta recibir la respuesta del
daemon. En 3.7, `legacy-quarantine-maintenance` añade resumen y purga
correlacionados de cuarentena huérfana; la respuesta solo contiene conteo y
bytes acotados, nunca payload raw. Cada capability se retira al negociar con un
minor anterior.

## Decisión

El transporte local inicia con `initialize/initialized` y negocia versión
major/minor, builds, token de instalación y capacidades. Control usa requests y
responses correlacionados, errores tipados y validación runtime generada desde
schemas Zod. Las suscripciones llevan `subscriptionId`, `seq` monotónico y
replay `afterSeq`; los clientes que negocian paginación inversa reciben primero
un tail consistente y pueden pedir páginas anteriores mediante un cursor
exclusivo. PTY conserva un canal binario independiente.

Límites iniciales: frame de control 1 MiB, payload de herramienta inline 256
KiB, página de 200 items o 512 KiB y cola por cliente de 8 MiB. Un cliente lento
recibe `OVERLOADED`; resize y deltas pueden coalescerse, pero un evento durable
nunca se descarta silenciosamente. El flujo PTY añade créditos hasta el callback
de escritura de xterm y fuerza detach/resnapshot si el renderer deja de
confirmar progreso.

## Consecuencias

Una incompatibilidad major bloquea la conexión con un error explícito. fi
no mata ni sustituye automáticamente un daemon incompatible que todavía puede
tener PTYs o turnos vivos; el supervisor solo relanza después de que el proceso
dueño haya terminado y el lock de instancia quede libre. Schemas exportados y
fixtures versionadas son parte de la API pública y se verifican con duplicados,
reordenamiento y desconexión.
