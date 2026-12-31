# ADR-0003: seguridad y perfiles de ejecución

Estado: retirada en parte.

> **Retirada el 30-dic-2026.** fi ya no tiene chat propio: los agentes corren con su CLI en una terminal, con sus
> permisos. `managed-safe`, `native-compat`, el helper de Claude y sus canarios salieron del
> producto. Sigue vigente el último párrafo: renderer, bridge, socket y archivos privados.

Estado de implementación: `managed-safe` permanece bloqueado para un runtime
hasta que su descriptor certifique tanto aprobación por invocación como
sandbox de filesystem. El sandbox de Claude SDK 0.3.227 aún no se anuncia como
certificado: falta un canary sobre la `.app` empaquetada con `denyRead: ['/']`,
raíces mínimas reabiertas y pruebas negativas en HOME, `/Library`,
`/private/var` y volúmenes externos. El mismo canary debe demostrar que una
herramienta no puede extraer credenciales mediante `/usr/bin/security`,
Keychain/XPC, sockets locales ni un agente SSH, aunque el proceso host sí pueda
autenticar al SDK. Mientras tanto la UI exige elegir `native-compat` y conserva
su advertencia permanente.

El SDK de Claude ya no se importa dentro del daemon general. Cada turno se
ejecuta mediante un helper empaquetado separado, con protocolo NDJSON estricto
y acotado, entorno allowlist exclusivo de Claude, backpressure y cierre del
grupo de procesos confirmado mediante `SIGTERM`→`SIGKILL`. El daemon conserva
solo el contrato portable y no expone credenciales de Codex, SSH, GitHub, npm o
AWS al helper. Esta separación reduce el radio de un fallo del SDK, pero no
convierte por sí sola el sandbox nativo de Claude en `managed-safe` certificado.

## Decisión

`managed-safe` es el perfil predeterminado. Usa entorno mínimo, ignora fuentes
de configuración del proyecto y del usuario, aplica sandbox del sistema a todo
el árbol de procesos y una política obligatoria `PreToolUse` antes de pedir una
decisión interactiva. Escritura queda limitada al worktree y red/rutas externas
empiezan denegadas. Aprobaciones explícitas pueden tener alcance once, turn o
session y siempre quedan auditadas antes del efecto.

Cada turno tiene un límite absoluto de una hora en el host. Claude managed-safe
añade además un presupuesto duro de USD 5 y 100 turns del SDK; cambiar esos
valores requerirá una preferencia visible, nunca una variable heredada en
silencio. El timeout aborta el runtime y deniega solicitudes pendientes. Si el
iterador ignora la señal durante diez segundos, el host invalida fatalmente el
daemon; nunca se usa el mero envío de `abort` como sustituto del cierre
confirmado antes de borrar.

`native-compat` es opt-in por sesión, puede cargar configuración nativa y muestra
permanentemente que fi no garantiza aprobación por invocación ni
aislamiento completo. La policy del proveedor nunca se presenta como sandbox.

Electron usa renderer sandboxed, CSP estricta, navegación/ventanas/permisos
denegados y un bridge con validación de sender, schema y tamaño. Solo URLs
`https:` validadas se abren en el navegador externo. Socket, archivos y
directorios son privados; notificaciones y logs no contienen prompts ni
resultados sensibles por defecto.
