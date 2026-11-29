const { chromium } = require('playwright')
const { spawn } = require('child_process')
const ROOT = process.argv[2], PORT = 3119
const sleep = (ms) => new Promise(r => setTimeout(r, ms))
let fails = 0
const ok = (c, m) => { console.log((c ? 'PASS ' : 'FAIL ') + m); if (!c) fails++ }
;(async () => {
  const srv = spawn('node', [ROOT + '/src/plugins/monitoring/server-example/collector.js', PORT, ROOT], { stdio: 'ignore', env: { ...process.env, WEXM_DATA: '/tmp/none.ndjson' } })
  await sleep(500)
  const b = await chromium.launch(); const p = await (await b.newContext()).newPage()
  let dialog = false; p.on('dialog', d => { dialog = true; d.dismiss() })
  await p.goto(`http://localhost:${PORT}/src/plugins/monitoring/demo/viewer.html`); await sleep(500)
  const X = '"><img src=x onerror="window.__xss=1;alert(1)">'
  const now = Date.now()
  await p.evaluate(({ X, now }) => {
    const base = { sid: 's1', vid: 'v1', env: { vw: 1280 }, pid: 'p1', path: '/p' + X }
    const ev = [
      { ...base, type: 'pageview', ts: now, title: X, ref: 'https://e.com/' + X },
      { ...base, type: 'click', ts: now + 1, x: 10, y: 10, w: 1280, h: 800, dw: 1280, dh: 1000, sel: X, tag: 'div', text: X, lay: X, fx: 1, vx: 5, vy: 5 },
      { ...base, type: 'rage', ts: now + 2, x: 1, y: 1, n: 3, sel: X, tag: 'a' }, { ...base, type: 'dead', ts: now + 3, x: 1, y: 1, sel: X, tag: 'a' },
      { ...base, type: 'error', ts: now + 4, kind: X, message: X, stack: X, src: X, line: 1 },
      { ...base, type: 'event', ts: now + 5, name: X, props: { [X]: X } },
      { ...base, type: 'form', ts: now + 6, form: X, fid: 'f1', stage: 'view', step: 1, stepName: X, steps: 2 },
      { ...base, type: 'form', ts: now + 7, form: X, fid: 'f1', stage: 'leave', step: 1, stepName: X, last: X, fields: [{ k: X, l: X, t: X, foc: 1, ms: 5, chg: 0, inv: 0, fl: 0, rq: 1 }] },
      { ...base, type: 'state', ts: now + 8, name: 'cart', val: { n: 1, qty: 1, value: 5, items: [{ id: X, qty: 1, price: 5 }] } },
      { ...base, type: 'vitals', ts: now + 9, lcp: 100 }, { ...base, type: 'modal', ts: now + 10, key: X, action: 'open' },
    ]
    window.inst = WexMonitoringViewer.mount('#v', { events: ev })
  }, { X, now })
  for (const tab of ['overview', 'heat', 'forms', 'funnels', 'issues', 'events']) { await p.click(`[data-tab=${tab}]`); await sleep(400) }
  await p.selectOption('[data-a=hlayer]', { index: 1 }).catch(() => {})
  await p.click('[data-tab=heat]'); await sleep(300); await p.click('[data-a=hmode][data-v=elements]'); await sleep(600)
  ok(!dialog, 'alert не сработал')
  ok(!(await p.evaluate(() => window.__xss)), 'onerror из данных не выполнился')
  ok((await p.evaluate(() => document.querySelectorAll('#v img').length)) === 0, 'в DOM вьюера нет <img> из данных')
  await b.close(); srv.kill()
  console.log(fails ? `\n${fails} FAILED` : '\nALL PASS'); process.exit(fails ? 1 : 0)
})().catch(e => { console.error(e); process.exit(2) })
