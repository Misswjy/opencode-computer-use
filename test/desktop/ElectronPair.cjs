// UI actions come from the test's embedded Driver. The app's
// stdin channel can only read the fixture state or end the test.
const { app, BrowserWindow, screen } = require("electron")
const assert = require("node:assert/strict")
const { createReadStream } = require("node:fs")
const { createInterface } = require("node:readline")
const mac = process.platform === "darwin"
if (mac) app.setActivationPolicy("accessory")

async function openWindow(id) {
  const { x, y } = screen.getPrimaryDisplay().workArea
  const pad = id === "A" ? 12 : 0
  const win = new BrowserWindow({
    title: `OC Electron ${id}`, frame: false, show: false, skipTaskbar: true, resizable: false,
    x: x + 32 - pad, y: y + 32 - pad + (mac && id === "A" ? 280 : 0), width: 360 + pad * 2, height: 244 + pad * 2,
  })
  const activation = { focus: 0, activated: 0 }
  win.on("focus", () => activation.focus++)
  if (!mac) win.hookWindowMessage(0x001c, wParam => { // WM_ACTIVATEAPP
    if (wParam.readUInt32LE()) activation.activated++
  })
  const html = `<!doctype html>
    <meta charset="utf-8"><title>OC Electron ${id}</title>
    <style>
      body { margin: 16px; background: ${id === "A" ? "#cef4db" : "#bcd7ff"}; font: 16px sans-serif }
      button, input { box-sizing: border-box; width: 148px; height: 36px; font: inherit }
      #list { margin-top: 12px; width: 300px; height: 96px; overflow: auto; background: white; line-height: 24px }
      #pad { margin-top: 12px; width: 300px; height: 50px; background: #a0aaba }
    </style>
    <button id="button">Action-${id}</button>
    <input id="field" aria-label="Edit-${id}">
    <div id="list" role="region" aria-label="List-${id}" tabindex="0">
      ${Array.from({ length: 32 }, (_, i) => `<div>Row ${i}</div>`).join("")}
    </div>
    <div id="pad"></div>
    <script>
      const events = { presses: 0, edits: 0, keys: 0, downs: 0, moves: 0, ups: 0 }
      button.onclick = () => events.presses++
      field.oninput = () => events.edits++
      document.onkeydown = () => events.keys++
      document.onpointerdown = () => events.downs++
      document.onpointermove = e => { if (e.buttons) events.moves++ }
      document.onpointerup = () => events.ups++
      function readState() { return { ...events, text: field.value, top: list.scrollTop } }
    </script>`
  await win.loadURL("data:text/html;charset=utf-8," + encodeURIComponent(html))
  win.showInactive()
  return { win, activation }
}

function describe({ win }) {
  const bounds = win.getContentBounds()
  return {
    windowId: mac ? win.getMediaSourceId().split(":")[1] : String(win.getNativeWindowHandle().readBigUInt64LE()),
    dpi: (mac ? 72 : 96) * screen.getPrimaryDisplay().scaleFactor,
    secondary: false, contentWidth: bounds.width, contentHeight: bounds.height,
  }
}

async function run() {
  await app.whenReady()
  app.setAccessibilitySupportEnabled(true)
  const B = await openWindow("B")
  const A = await openWindow("A")
  // Electron replaces process.stdin with an EOF stream. Use the inherited pipe directly.
  const commands = createInterface({ input: createReadStream(null, { fd: 0, autoClose: false }) })
  console.log(JSON.stringify({ A: describe(A), B: describe(B) }))
  for await (const command of commands) {
    if (command !== "state") break
    const cover = A.win.getContentBounds()
    const target = B.win.getContentBounds()
    if (!mac) assert(cover.x <= target.x && cover.y <= target.y &&
      cover.x + cover.width >= target.x + target.width && cover.y + cover.height >= target.y + target.height)
    const [a, b] = await Promise.all([A, B].map(async ({ win, activation }) => ({
      ...await win.webContents.executeJavaScript("readState()"), ...activation,
    })))
    console.log(JSON.stringify({ A: a, B: b }))
  }
  app.exit([A, B].some(({ activation }) => activation.focus || activation.activated) ? 1 : 0)
}

run().catch(error => {
  console.error(error)
  app.exit(2)
})
