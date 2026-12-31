# ADR-0004: persistencia y borrado

Estado: retirada.

> **Retirada el 30-dic-2026.** fi ya no tiene chat propio: los agentes corren con su CLI en una terminal, con sus
> permisos. fi ya no abre, migra ni borra la base de chats. Lo que hubiera sigue en el disco, sin
> tocar: `<userData>/chats` y `~/.termd/chats`.

Estado de implementación: parcial y fail-closed. SQLite v7, WAL, migraciones,
permisos privados, approvals, bindings, workspaces, audit y las tablas
autoritativas `agent_threads`, `agent_turns`, `agent_items` y `agent_events` ya
están activos. Los deltas son efímeros y el store rechaza persistirlos; reintenta
un evento durable solo cuando `seq` y contenido coinciden exactamente. Aún no
hay blobs externos ni todos los adapters producen este dominio de forma
end-to-end. La migración corrupta conserva las líneas no importables en una
cuarentena SQLite privada y acotada. Cuando el ID se recupera y existe metadata,
la fila queda ligada al chat y su borrado la purga. Una línea sin propietario
recuperable conserva `chat_id = NULL` y se administra como cuarentena huérfana:
la UI solo recibe conteo/tamaño y ofrece una purga explícita, transaccional e
idempotente. Un marker durable impide confirmar éxito hasta que
`wal_checkpoint(TRUNCATE)` termina; el raw nunca cruza IPC. El informe externo
contiene solo hashes y ubicaciones. La ruta vinculada usa `secure_delete`
sin confirmar éxito hasta truncar el WAL; `incremental_vacuum` continúa después
como mantenimiento acotado, no como un `VACUUM` síncrono tras cada borrado.

## Decisión

fi persiste en SQLite bajo el `userData` explícito de Electron, con WAL,
foreign keys, migraciones versionadas, transacciones y `secure_delete`. Threads,
turns, items/eventos, aprobaciones, bindings, workspaces y auditoría tendrán
propiedad definida; payloads grandes viven en blobs privados referenciados.

La migración desde JSONL primero corrige permisos, después importa líneas
válidas en una transacción, informa corrupción mediante hashes y elimina todos
los orígenes solo tras verificar el commit. Borrar marca la sesión closing,
aborta el runtime, resuelve aprobaciones, espera todas las escrituras y escribe
un marker durable junto con el `DELETE`. La operación solo se confirma después
de un `wal_checkpoint(TRUNCATE)`; si un lector lo impide, el marker conserva el
tombstone y el siguiente arranque reconcilia el purge antes de listar. Código,
rama y worktree se preservan.

La cuarentena huérfana se elimina únicamente tras consentimiento explícito. La
transacción borra solo filas con `chat_id IS NULL`, conserva las ligadas a chats
y deja un marker recuperable si un lector impide truncar el WAL. Mientras ese
marker exista, resumen y purga fallan cerrados en vez de afirmar un borrado
físico incompleto.

## Consecuencias

El historial que conserve un proveedor externo se explica por separado y solo
se elimina mediante su API cuando exista y el usuario lo pida. Los tests deben
probar que un chat no revive y que no queda contenido recuperable en DB, WAL o
blobs propios.
