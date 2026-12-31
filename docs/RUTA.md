# Ruta

fi no compite en el motor de terminal: lo toma prestado. Invierte en lo que las demás no hacen —sesiones que
arrancan informadas, saber qué agente te necesita, feedback loops— y mide su calidad con baterías ajenas.

## Hecho

- Estado de los agentes por hooks (Claude) y por OSC 7501, el
  [Program Status Protocol](https://mitchellh.com/writing/program-status-osc7501), también dentro de `ssh`.
- Claude, Codex, Grok, Gemini o cualquier CLI, por configuración.
- `fi-bucle`: construir, verificar, corregir.
- Dictado en el propio Mac: mantener una tecla, hablar y soltar. Escribe; nunca envía.
- Rutinas de solo lectura, con una bandeja para lo que espera una decisión.

## Sigue

1. **Medir la terminal** en cada cambio: [esctest2](https://github.com/ThomasDickey/esctest2),
   [ucs-detect](https://github.com/jquast/ucs-detect) y [vtebench](https://github.com/alacritty/vtebench), contra una
   línea base.
2. **Firma, notarización y actualización automática**, con el permiso de micrófono separado del resto de la app.
3. **El motor**: evaluar [libghostty-vt](https://lib.ghostty.org/vt/release-notes.html) en el daemon, solo si las
   mediciones lo piden.

## No

- Una interfaz de chat propia: los agentes ya tienen la suya.
- Banderas que omitan los permisos de un agente.
- Telemetría.
