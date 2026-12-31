# Gate E2E de Electron

`npm run test:e2e:electron` compila el daemon y la aplicación y luego lanza el
main real de Electron con Playwright. Cada ejecución usa `HOME` y `userData`
privados, no hereda credenciales de providers y cierra explícitamente el daemon
desacoplado y la PTY. El daemon de prueba es el de producción y se niega a
arrancar si sus datos o su `HOME` caen fuera de la carpeta temporal.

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

La cobertura base comprueba el arranque en una terminal, zsh/PTY y UTF-8 reales, confinamiento de `window.open` y
`will-navigate`, y cierre limpio. `agentes.e2e.ts` recorre la paleta y el
selector de agentes con un guion del `HOME` aislado: ninguna CLI real se lanza.

`uso-diario.e2e.ts` cubre paneles, avisos (simulados: `Notification.show` solo se
apunta), procesos, un bucle completo con agente falso y la reapertura tras
reiniciar app y daemon con el mismo `HOME`.

`rutinas.e2e.ts` activa una rutina con un agente falso en el daemon de producción: corre, deja la atención en el pie,
abre su informe, se apaga al cambiar su definición y no se repite al relevar el daemon.

`mesa.e2e.ts` responde a agentes falsos sin ir a su terminal: estado que cambia, permisos (solo se va a ellos), shells y
bucles, orden estable, dictado y un daemon anterior.

`intentos.e2e.ts` encarga lo mismo a dos agentes falsos en un repo propio: confirma, los ve correr sin ceder el foco, compara,
deja la unión escrita y descarta; y mata el daemon a mitad de uno. `FI_FOTOS_INTENTOS=/ruta` guarda una captura de cada paso.

`actualizacion.e2e.ts` abre fi contra un daemon de otro build (se borra su
registro con la app cerrada): libre, lo releva; ocupado, avisa y no cierra nada. Con
`FI_E2E_DAEMON_ANTERIOR=/ruta/termd.mjs` repite el relevo contra el daemon de verdad de otra versión: sin esa variable,
esas dos pruebas se saltan.

`dictado.e2e.ts` dicta con un guion en vez de `fi-dictado`: ninguna prueba abre
el micrófono ni pide permiso (con `NODE_ENV=test`, sin ese guion no se ofrece
dictar).

Cada lanzamiento crea y commitea un repositorio Git privado y separado del
`userData`. Se ejecuta en serie por diseño: paralelizar shells gráficos, Git
worktrees y sockets locales crea ruido sin aumentar la señal de este gate.
