const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("rakazoPointOverlay", {
  pointer: (x, y, add) => ipcRenderer.invoke("desktop.pointOverlay.pointer", x, y, add),
  region: (x, y, width, height, add) =>
    ipcRenderer.invoke("desktop.pointOverlay.region", x, y, width, height, add),
  key: (key, text) => ipcRenderer.invoke("desktop.pointOverlay.key", key, text),
  onFrame: (listener) => {
    const handler = (_event, frame) => listener(frame);
    ipcRenderer.on("desktop.pointOverlay.frame", handler);
    return () => ipcRenderer.off("desktop.pointOverlay.frame", handler);
  },
});
