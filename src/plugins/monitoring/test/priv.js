const { chromium } = require('playwright')
const { spawn } = require('child_process')
require('fs').rmSync('/tmp/t-priv.ndjson', { force: true })
const ROOT = process.argv[2], PORT = 3113
const sleep = (ms) => new Promise(r => setTimeout(r, ms))
let fails = 0
const ok = (c, m) => { console.log((c ? 'PASS ' : 'FAIL ') + m); if (!c) fails++ }
;(async () => {
  const srv = spawn('node', [ROOT + '/src/plugins/monitoring/server-example/collector.js', PORT, ROOT], { stdio: 'ignore', env: { ...process.env, WEXM_DATA: '/tmp/t-priv.ndjson' } })
  await sleep(500)
  const base = `http://localhost:${PORT}`
  const evs = async () => (await fetch(base + '/api/events')).json()
  const reset = () => fetch(base + '/api/reset')
  const url = base + '/src/plugins/monitoring/demo/plain.html'
  const browser = await chromium.launch()

  // 1. consent: пока не optIn — ничего
  let ctx = await browser.newContext(); let p = await ctx.newPage()
  await p.goto(url); await sleep(300)
  await p.click('#b'); await p.evaluate(() => WexMonitoring.flush()); await sleep(500)
  ok((await evs()).length === 0, 'consent=true: до optIn ничего не уходит')
  await p.evaluate(() => WexMonitoring.optIn()); await sleep(100)
  await p.click('#b'); await p.evaluate(() => WexMonitoring.flush()); await sleep(500)
  let e = await evs()
  ok(e.some(x => x.type === 'pageview') && e.some(x => x.name === 'plain_click'), 'после optIn: pageview + событие (' + e.map(x => x.type).join(',') + ')')
  ok(!e.some(x => x.type === 'move'), 'data-cursor="clicks": движение не пишется')
  ok(e.every(x => x.site === 'plain'), 'site из data-атрибута')
  // 2. optOut
  await reset()
  await p.evaluate(() => WexMonitoring.optOut()); await p.click('#b'); await p.evaluate(() => WexMonitoring.flush()); await sleep(400)
  ok((await evs()).length === 0, 'optOut: события не уходят')
  await p.reload(); await sleep(300); await p.click('#b'); await p.evaluate(() => WexMonitoring.flush()); await sleep(400)
  ok((await evs()).length === 0, 'optOut переживает перезагрузку')
  await ctx.close()

  // 3. DNT
  await reset()
  ctx = await browser.newContext(); p = await ctx.newPage()
  await p.addInitScript(() => Object.defineProperty(Navigator.prototype, 'doNotTrack', { get: () => '1' }))
  await p.addInitScript(() => localStorage.setItem('wexm:consent', '1'))
  await p.goto(url); await sleep(300); await p.click('#b'); await p.evaluate(() => WexMonitoring.flush()); await sleep(400)
  ok((await evs()).length === 0, 'DNT=1 уважается')
  await ctx.close()

  // 4. офлайн-буфер: сервер недоступен -> stash -> дослать после online
  await reset()
  ctx = await browser.newContext(); p = await ctx.newPage()
  await p.addInitScript(() => localStorage.setItem('wexm:consent', '1'))
  await p.goto(url); await sleep(300)
  await ctx.setOffline(true)
  await p.click('#b'); await p.evaluate(() => WexMonitoring.flush()); await sleep(300)
  const stash = await p.evaluate(() => localStorage.getItem('wexm:q'))
  ok(stash && stash.length > 10, 'офлайн: батч сохранён в localStorage')
  await ctx.setOffline(false); await p.evaluate(() => window.dispatchEvent(new Event('online'))); await sleep(800)
  e = await evs()
  ok(e.some(x => x.name === 'plain_click'), 'после online: батч доставлен')
  ok(!(await p.evaluate(() => localStorage.getItem('wexm:q'))), 'буфер очищен')
  // дедуп по bid на стороне коллектора: повторная отправка того же тела
  const n0 = (await evs()).length
  const body = JSON.stringify({ v: 1, bid: 'dup1', events: [{ type: 'x' }] })
  await fetch(base + '/api/collect', { method: 'POST', body }); await fetch(base + '/api/collect', { method: 'POST', body })
  ok((await evs()).length === n0 + 1, 'коллектор дедуплицирует по bid')
  await ctx.close()

  await browser.close(); srv.kill()
  console.log(fails ? `\n${fails} FAILED` : '\nALL PASS'); process.exit(fails ? 1 : 0)
})().catch(e => { console.error(e); process.exit(2) })
