// Las pruebas abren la app de verdad. Con esto corren invisibles, sin icono en
// el Dock, sin quitar el foco ni interceptar el ratón de quien trabaja en este
// Mac. `FI_E2E_VISIBLE=1` las enseña.
/* global require */
// eslint-disable-next-line @typescript-eslint/no-require-imports -- `electron -r` solo carga CommonJS.
const { app, BrowserWindow } = require('electron')

app.commandLine.appendSwitch('disable-backgrounding-occluded-windows')
app.commandLine.appendSwitch('disable-renderer-backgrounding')
app.focus = () => {}

// La app se cree al frente: es lo que comprueban las pruebas.
BrowserWindow.prototype.isFocused = () => true
BrowserWindow.prototype.focus = () => {}
BrowserWindow.prototype.show = function () {
  this.showInactive()
}
app.on('browser-window-created', (_evento, ventana) => {
  ventana.setOpacity(0)
  ventana.setIgnoreMouseEvents(true)
})
