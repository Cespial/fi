<img src="docs/img/fi.png" width="72" alt="φ">

# fi

Una terminal para trabajar con agentes. Pequeña, en blanco y negro, para macOS.

[English](README.en.md) · [guía](docs/GUIA.md) · [ruta](docs/RUTA.md) · estado: experimental (0.0.1)

![Abrir un proyecto, hablarle a otro agente, responder desde la mesa y comparar dos intentos](docs/img/fi.gif)

En reposo solo se ve la terminal y un pie de una línea. Todo lo demás sale en una franja abajo cuando lo pides,
y desaparece.

## Qué hace

- **Todos tus agentes en un solo lugar.** `⌘U` abre la mesa: quién te necesita, quién terminó, qué dijo. Le respondes
  ahí mismo, sin ir a su terminal.
- **Le hablas a cualquiera.** Mantén `⌘` derecha y di «dile a Facturas que corra las pruebas». Ves a quién va y qué
  dice; `↵` lo envía. Se transcribe en tu Mac.
- **Un encargo, varios intentos.** Claude y Codex lo resuelven a la vez, cada uno en su copia del proyecto. fi corre tus
  pruebas, los compara y te deja escrita la orden para unir el que elijas.
- **Retoma lo de cualquier día.** Escribe en `⌘P` una palabra de lo que hablaste con Claude o Codex y vuelve a esa
  conversación, en su carpeta.
- **Arranca informada.** Al abrir un agente en un proyecto, lee tus notas y te dice qué pasó, qué espera tu
  decisión y qué propone.
- **Construir → verificar → corregir.** `fi-bucle` corre el agente, luego tus pruebas, y le devuelve el error
  hasta que pasen o se acaben las vueltas.
- **Tus agentes, con su propia CLI.** Claude Code, Codex, Grok, Gemini o la que uses, con sus permisos normales. fi nunca
  aprueba un permiso por ti ni ejecuta nada por su cuenta.
- **Las terminales sobreviven a la ventana.** Viven en un proceso aparte: cierra fi y tus agentes siguen.

![Tres paneles: código, servidor y un bucle que falla y luego pasa](docs/img/paneles.png)

## Instalar

Por ahora se compila desde el código. Requiere macOS 14 o posterior en Apple Silicon y Node 22.12 o posterior.

```sh
git clone https://github.com/Cespial/fi.git
cd fi
npm ci
npm run package:dir
cp -R dist/mac-arm64/fi.app /Applications/
```

La app queda sin firmar ni notarizar. Para desarrollo: `npm run dev`.

## Teclas

|             |                                     |
| ----------- | ----------------------------------- |
| `⌘K`        | comandos                            |
| `⌘P`        | proyectos y conversaciones          |
| `⌘J`        | abrir un agente                     |
| `⌘D` `⇧⌘D`  | dividir a la derecha, abajo         |
| `⌘` derecha | dictar, mientras la mantienes       |
| `⌘U`        | la mesa: todos los agentes          |
| `⌘↑` `⌘↓`   | comando anterior, siguiente         |
| `⇧⌘C`       | copiar la salida del último comando |
| `⌥⌘R`       | repetir el último comando al lado   |

El resto está en la [guía](docs/GUIA.md).

## Configurar

En `⌘P`, parado en una carpeta, la añades como proyecto. Lo demás vive en un archivo, `~/.fi/config.json`, que se
recarga solo. Hay un [ejemplo](ejemplos/config.json) con agentes,
un proyecto, un bucle y una rutina.

## Cómo está hecha

Electron y [xterm.js](https://github.com/xtermjs/xterm.js) para la ventana; un daemon en Node, dueño de las
terminales, que habla con ella por un socket local con un protocolo versionado. TypeScript de punta a punta.

```
apps/estacion      la app
packages/daemon    terminales, estado de los agentes, fi-bucle
packages/protocol  el protocolo entre los dos
packages/client    el cliente
docs/adr           por qué está hecha así
```

El nombre interno, `estacion`, es el que tuvo antes de llamarse fi.

```sh
npm run check              # formato, lint, tipos, pruebas y build
npm run test:e2e:electron  # la app de verdad, sin quitarte el foco
```

## Límites

fi es Electron: [Ghostty](https://ghostty.org), que es nativa, pesa menos y pinta más rápido. Lo mejor de fi depende de zsh. No está firmada. Dictar pide macOS 26, y el permiso de micrófono es de toda la app, no
solo del dictado ([detalle](docs/GUIA.md#límites-conocidos)). Con Codex solo se sabe que pide atención, no por qué. Es un
proyecto de una persona, hecho con agentes, y todavía joven.

El aspecto le debe mucho a [fx](https://fx.sh), de Vercel Labs. fi no está afiliada a Vercel, Anthropic ni OpenAI.

## Licencia

[Apache-2.0](LICENSE)
