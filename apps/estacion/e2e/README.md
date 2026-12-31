# Gate E2E de Electron

`npm run test:e2e:electron` compila el daemon y la aplicación y luego lanza el
main real de Electron con Playwright. Cada ejecución usa `HOME` y `userData`
privados, no hereda credenciales de providers y cierra explícitamente el daemon
desacoplado y la PTY. El daemon de prueba se niega a arrancar si algún dato suyo,
también el `~/.termd` que migraría, cae fuera de la carpeta temporal.

El gate usa la salida de `electron-vite` (`apps/estacion/out`) porque Playwright
necesita controlar Electron mediante su puerto de automatización. El artefacto
empaquetado tiene un gate independiente y complementario: además del daemon,
lanza el ejecutable sin `ELECTRON_RUN_AS_NODE` y exige una BrowserWindow real y
estable con `HOME` y `userData` temporales:

```sh
npm run package:dir
npm run package:inspect
npm run package:smoke
```

La cobertura base comprueba el arranque en una terminal sin rastro del chat
propio, zsh/PTY y UTF-8 reales, confinamiento de `window.open` y
`will-navigate`, y cierre limpio. `agentes.e2e.ts` recorre la paleta y el
selector de agentes con un guion del `HOME` aislado: ninguna CLI real se lanza.

`uso-diario.e2e.ts` cubre paneles, avisos (simulados: `Notification.show` solo se
apunta), procesos, un bucle completo con agente falso y la reapertura tras
reiniciar app y daemon con el mismo `HOME`.

`rutinas.e2e.ts` activa una rutina con un agente falso en el daemon de producción: corre, deja la atención en el pie,
abre su informe, se apaga al cambiar su definición y no se repite al relevar el daemon.

`actualizacion.e2e.ts` abre fi contra un daemon de otro build (se borra su
registro con la app cerrada): libre, lo releva; ocupado, avisa y no cierra nada.

`dictado.e2e.ts` dicta con un guion en vez de `fi-dictado`: ninguna prueba abre
el micrófono ni pide permiso (con `NODE_ENV=test`, sin ese guion no se ofrece
dictar).

La vista de chat propia está oculta por defecto; `agent-fake.e2e.ts` la enciende
con `launchEstacion({ chatPropio: true })`, que escribe el `config.json` del
`HOME` temporal.

`agent-fake.e2e.ts` usa un segundo entrypoint de daemon compilado únicamente
bajo `apps/estacion/e2e/dist`. Conserva `SessionManager`, `IpcServer`, SQLite,
suscripciones, worktrees y supervisor reales; solo sustituye el runtime remoto
por un guion determinista que permite comprobar streaming, aprobaciones,
preguntas, abort, crash/replay y borrado sin credenciales ni red. El build
comprueba además que su marcador no aparezca en `packages/daemon/dist/termd.mjs`;
electron-builder solo incluye ese daemon productivo, nunca el bundle E2E.

Cada lanzamiento crea y commitea un repositorio Git privado y separado del
`userData`. Se ejecuta en serie por diseño: paralelizar shells gráficos, Git
worktrees y sockets locales crea ruido sin aumentar la señal de este gate.
