const { contextBridge, ipcRenderer } = require("electron");

// The Notch page can only listen: main pushes it the state the app window composed.
contextBridge.exposeInMainWorld("rakazoNotch", {
  onState: (listener) => {
    ipcRenderer.on("desktop.notch.state", (_event, state) => listener(state));
  },
});
