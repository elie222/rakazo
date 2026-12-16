const { ipcRenderer } = require("electron");
ipcRenderer.on("point.guide", (_event, { name, icon, instruction, done, dir, lang, theme }) => {
  document.documentElement.dir = dir;
  document.documentElement.lang = lang;
  document.documentElement.dataset.theme = theme;
  document.querySelector("img").src = icon;
  document.querySelector("strong").textContent = name;
  document.querySelector("p").textContent = instruction;
  document.querySelector("button").textContent = done;
});
window.addEventListener("DOMContentLoaded", () => {
  document.querySelector("div").ondragstart = (event) => {
    event.preventDefault();
    void ipcRenderer.invoke("desktop.pointPermission.drag");
  };
  document.querySelector("button").onclick = () => window.close();
});
