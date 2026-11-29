// Прогоняет N сессий через реальный трекер на shop.html и сохраняет события из коллектора в sim-events.json
const { chromium } = require('playwright')
const { spawn } = require('child_process')
const fs = require('fs')
const ROOT = process.argv[2], N = +process.argv[3] || 80, OUT = process.argv[4], PORT = 3116
const sleep = (ms) => new Promise(r => setTimeout(r, ms))
const R = Math.random, chance = (p) => R() < p
let seed = 12345; const rnd = () => (seed = (seed * 1664525 + 1013904223) % 4294967296) / 4294967296
const ch = (p) => rnd() < p
async function wander(p, w, h, n) { for (let i = 0; i < n; i++) { await p.mouse.move(rnd() * w, 80 + rnd() * (h - 100), { steps: 4 }); await sleep(30 + rnd() * 60) } }
async function session(browser, i) {
  const kind = rnd() < 0.68 ? 'desktop' : rnd() < 0.65 ? 'mobile' : 'tablet'
  const vp = { desktop: { width: 1280, height: 800 }, mobile: { width: 390, height: 780 }, tablet: { width: 768, height: 1024 } }[kind]
  const ctx = await browser.newContext({ viewport: vp, hasTouch: kind === 'mobile' }); const p = await ctx.newPage()
  p.setDefaultTimeout(5000)
  try {
    await p.goto(`http://localhost:${PORT}/src/plugins/monitoring/demo/shop.html`); await sleep(300)
    if (kind !== 'mobile') await wander(p, vp.width, vp.height, 4 + (rnd() * 8 | 0))
    await p.evaluate((y) => window.scrollTo(0, y), rnd() * 2400); await sleep(150)
    if (ch(0.1)) { for (let k = 0; k < 4; k++) await p.click('.banner', { delay: 10 }).catch(() => {}) }       // rage на баннере (ничего не делает)
    if (ch(0.04)) await p.evaluate(() => setTimeout(() => { throw new Error('Cannot read properties of undefined (reading "price")') }, 0))
    if (ch(0.12)) { await p.click('#sub').catch(() => {}) }
    // добавление в корзину: товар 1 популярнее
    if (!ch(0.82)) { await p.close(); await ctx.close(); return }
    const pick = () => { const r = rnd(); return r < 0.4 ? 1 : r < 0.6 ? 3 : r < 0.75 ? 2 : r < 0.85 ? 5 : r < 0.93 ? 6 : 4 }
    for (let k = 0, n = 1 + (rnd() * 2 | 0); k < n; k++) { await p.click('#add-' + pick()); await sleep(120) }
    if (ch(0.1)) { await p.click('#buy-2').catch(() => {}); await sleep(700) }
    if (!ch(0.72)) { await p.close(); await ctx.close(); return }
    await p.click('#cartbtn'); await sleep(250)
    if (ch(0.05)) { await p.click('.rm').catch(() => {}) }
    if (!ch(0.86)) { await p.click('#close'); await p.close(); await ctx.close(); return }
    await p.click('#next'); await sleep(200)
    // шаг 2: доставка
    await p.fill('#f-name', 'User ' + i); await sleep(60)
    if (ch(0.1)) { await p.close(); await ctx.close(); return }
    await p.fill('#f-email', ch(0.9) ? `u${i}@mail.test` : 'bad'); await sleep(60)
    if (ch(0.45)) await p.fill('#f-phone', '+380501234567')
    if (ch(0.8)) await p.fill('#f-addr', 'Main st ' + i); else { await p.click('#f-addr'); }
    if (ch(0.35)) { await p.close(); await ctx.close(); return }            // бросили на адресе/городе
    if (ch(0.85)) await p.fill('#f-city', 'Kyiv'); else await p.click('#f-city')
    if (ch(0.6)) await p.fill('#f-zip', '01001')
    if (!ch(0.72)) { await p.click('#close'); await p.close(); await ctx.close(); return }
    await p.click('#next'); await sleep(200)
    // шаг 3: оплата
    if (ch(0.3)) { for (let k = 0; k < 4; k++) await p.click('#promo-apply', { delay: 10 }); await sleep(750) }     // «мёртвый» промокод
    if (ch(0.85)) await p.fill('#f-card', '4111111111111111'); else await p.click('#f-card')
    if (ch(0.7)) await p.fill('#f-exp', '12/29')
    if (ch(0.6)) await p.fill('#f-cvc', '123')
    if (!ch(0.68)) { await p.close(); await ctx.close(); return }           // самый частый отвал — оплата
    await p.click('#next'); await sleep(200)
    // шаг 4
    if (ch(0.85)) await p.check('#f-agree')
    if (!ch(0.86)) { await p.click('#close'); await p.close(); await ctx.close(); return }
    await p.click('#pay'); await sleep(250)
  } catch (e) { /* сессия оборвалась — тоже данные */ }
  await p.close().catch(() => {}); await ctx.close().catch(() => {})
}
;(async () => {
  const srv = spawn('node', [ROOT + '/src/plugins/monitoring/server-example/collector.js', PORT, ROOT], { stdio: 'ignore' })
  await sleep(500)
  const browser = await chromium.launch()
  let next = 0
  const worker = async () => { while (next < N) { const i = next++; await session(browser, i) } }
  const t0 = Date.now()
  await Promise.all(Array.from({ length: 6 }, worker))
  await sleep(1500)
  const ev = await (await fetch(`http://localhost:${PORT}/api/events`)).json()
  fs.writeFileSync(OUT, JSON.stringify(ev))
  console.log(`sessions=${N} events=${ev.length} in ${((Date.now() - t0) / 1000).toFixed(1)}s`, JSON.stringify(ev.reduce((a, e) => (a[e.type] = (a[e.type] || 0) + 1, a), {})))
  await browser.close(); srv.kill()
})()
