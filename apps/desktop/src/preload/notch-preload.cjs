const { contextBridge, ipcRenderer } = require("electron");

// The Notch page listens to what main pushes it, the state the app window composed and the edge
// of the screen it hangs from, and says whether the pointer is over its shape.
contextBridge.exposeInMainWorld("rakazoNotch", {
  onState: (listener) => {
    ipcRenderer.on("desktop.notch.state", (_event, state) => listener(state));
  },
  onEdge: (listener) => {
    ipcRenderer.on("desktop.notch.edge", (_event, edge) => listener(edge));
  },
  open: (chat) => ipcRenderer.invoke("desktop.notch.open", chat),
  pointer: (inside) => ipcRenderer.invoke("desktop.notch.pointer", inside),
});
