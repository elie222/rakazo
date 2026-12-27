import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { PNG } from "pngjs";

const screens = [
  ["00-start", "Get started"],
  ["01-chat", "Chat"],
  ["02-create", "Create menu"],
  ["03-new-bot", "New bot"],
  ["04-piper", "Choose a look"],
  ["05-right", "Right sidebar"],
  ["06-bot-settings", "Bot settings"],
  ["07-actions", "More actions"],
  ["08-account", "Account menu"],
  ["09-settings", "General settings"],
  ["10-style", "Bot style"],
  ["settings-models", "Models"],
  ["settings-approvals", "Approvals"],
  ["settings-computers", "Computers"],
  ["settings-memory", "Memory"],
  ["settings-spaces", "Spaces"],
  ["settings-usage", "Usage"],
  ["11-group", "Group chat"],
  ["12-group-panel", "Group panel"],
  ["13-search", "Search"],
  ["14-activity", "Activity"],
  ["15-connect", "Integrations"],
  ["16-created", "Created bot"],
  ["17-piper-right", "Piper’s computer"],
  ["18-avatar", "Avatar Studio"],
] as const;

export async function compare(dir: string) {
  const pairs: string[] = [];
  const options: string[] = [];
  for (const [id, label] of screens) {
    const darkOnly =
      id.startsWith("settings-") ||
      ["10-style", "16-created", "17-piper-right", "18-avatar"].includes(id);
    for (const dark of darkOnly ? [true] : id === "00-start" ? [false] : [false, true]) {
      const key = id + (dark ? "-dark" : "");
      const title = `${label} · ${dark ? "Dark" : "Light"}`;
      const figures: string[] = [];
      for (const [name, folder] of [
        ["Electron", "../electron"],
        ["Blood Bot", "."],
      ] as const) {
        const file = await readFile(resolve(dir, folder, `${key}.png`));
        const { width, height } = PNG.sync.read(file);
        assert.equal(width / height, 1120 / 740, key);
        figures.push(
          `<figure><figcaption>${name}</figcaption><img alt="${name} · ${title}" src="data:image/png;base64,${file.toString("base64")}"></figure>`,
        );
      }
      options.push(`<option value="${key}">${title}</option>`);
      pairs.push(`<section id="${key}" hidden>${figures.join("")}</section>`);
    }
  }
  const html = `<!doctype html><html lang="en"><meta charset="utf-8"><title>Rakazo · Electron and Blood Bot</title>
<meta name="viewport" content="width=device-width,initial-scale=1">
<style>
:root{color-scheme:light dark}body{margin:2.5%;font:14px -apple-system,BlinkMacSystemFont,system-ui}nav{display:flex;flex-wrap:wrap;gap:8px;align-items:center}select,button{font:inherit;padding:8px 12px;border-radius:10px;border:1px solid #8885;background:transparent;color:inherit;cursor:pointer}small{margin-left:auto}section:not([hidden]){display:grid;grid-template-columns:1fr 1fr;gap:16px}figure{margin:16px 0 0;min-width:0}figcaption{font-weight:600;margin:0 0 10px}img{width:100%;border-radius:12px;outline:1px solid #8884;cursor:zoom-in}.large section:not([hidden]){grid-template-columns:1fr}.large img{cursor:zoom-out}p{opacity:.72;line-height:1.45}@media(max-width:780px){section:not([hidden]){grid-template-columns:1fr}small{margin:0}}
</style><nav><button id="prev" aria-label="Previous">←</button><select id="menu" aria-label="Screen">${options.join("")}</select><button id="next" aria-label="Next">→</button><button id="zoom">Stack</button><small></small></nav>
${pairs.join("")}
<p>Separate disposable workspaces, same seed and 1120 × 740 window. Times and automatic bot looks vary. Blood created Piper after additional messaging tests. The local computer preview uses an emulator.</p>
<script>
const select=document.querySelector('select'),panes=[...document.querySelectorAll('section')];
function show(i){select.selectedIndex=(i+panes.length)%panes.length;panes.forEach((el,k)=>el.hidden=k!==select.selectedIndex);document.querySelector('small').textContent=(select.selectedIndex+1)+' / '+panes.length}
select.onchange=()=>show(select.selectedIndex);document.querySelector('#prev').onclick=()=>show(select.selectedIndex-1);document.querySelector('#next').onclick=()=>show(select.selectedIndex+1);
document.onclick=e=>{if(e.target.matches('img,#zoom'))document.querySelector('#zoom').textContent=document.body.classList.toggle('large')?'Side by side':'Stack'};
document.onkeydown=e=>{if(e.target!==select&&['ArrowLeft','ArrowRight'].includes(e.key))show(select.selectedIndex+(e.key==='ArrowLeft'?-1:1))};show(1)
</script></html>`;
  await writeFile(resolve(dir, "comparison.html"), html);
  console.log("Matched", pairs.length, "Electron and Blood screens");
}
