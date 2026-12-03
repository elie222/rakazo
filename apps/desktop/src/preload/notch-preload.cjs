const { contextBridge, ipcRenderer } = require("electron");

// The Notch page can only listen: main pushes it the state the app window composed and the
// edge of the screen it hangs from.
contextBridge.exposeInMainWorld("rakazoNotch", {
  onState: (listener) => {
    ipcRenderer.on("desktop.notch.state", (_event, state) => listener(state));
  },
  onEdge: (listener) => {
    ipcRenderer.on("desktop.notch.edge", (_event, edge) => listener(edge));
  },
});
