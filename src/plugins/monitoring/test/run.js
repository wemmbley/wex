const { chromium } = require('playwright')
const { spawn } = require('child_process')
require('fs').rmSync('/tmp/t-run.ndjson', { force: true })
const ROOT = process.argv[2]
const PORT = 3111
const sleep = (ms) => new Promise(r => setTimeout(r, ms))
let fails = 0
const ok = (c, m) => { console.log((c ? 'PASS ' : 'FAIL ') + m); if (!c) fails++ }
;(async () => {
  const srv = spawn('node', [ROOT + '/src/plugins/monitoring/server-example/collector.js', PORT, ROOT], { stdio: 'inherit', env: { ...process.env, WEXM_DATA: '/tmp/t-run.ndjson' } })
  await sleep(500)
  const base = `http://localhost:${PORT}`
  const events = async () => (await fetch(base + '/api/events')).json()
  const browser = await chromium.launch()
  const ctx = await browser.newContext({ viewport: { width: 1000, height: 700 } })
  await ctx.route(/example\.org/, r => r.fulfill({ status: 200, contentType: 'text/html', body: '<title>ext</title>ext' }))
  ctx.setDefaultTimeout(8000)
  const page = await ctx.newPage()
  const errors = []
  page.on('pageerror', e => errors.push(e.message))
  page.on('console', m => { if (m.type() === 'error') errors.push(m.text()) })
  await page.goto(base + '/src/plugins/monitoring/demo/index.html?utm_source=news&utm_medium=mail')
  await page.waitForSelector('#b-nav')
  await sleep(300)

  // курсор + клики
  await page.mouse.move(100, 100)
  for (let i = 0; i < 12; i++) { await page.mouse.move(100 + i * 30, 100 + i * 15); await sleep(120) }
  await page.click('#b-track')
  await page.click('#b-data')
  await page.click('#b-method')
  await page.evaluate(() => document.addEventListener('click', e => { if (e.target.closest('#a-out')) e.preventDefault() }))
  await page.click('#a-out')
  await sleep(200)
  await page.click('#b-err')
  await sleep(300)
  // rage: 4 быстрых клика
  for (let i = 0; i < 4; i++) await page.click('#dead', { delay: 10 })
  await sleep(900) // dead timeout 600
  // скролл
  await page.evaluate(() => window.scrollTo(0, 800)); await sleep(150)
  await page.evaluate(() => window.scrollTo(0, 99999)); await sleep(150)
  // SPA навигация
  await page.click('#b-nav')
  await sleep(300)
  await page.evaluate(() => history.replaceState({}, '', location.pathname + '?q=1'))  // не должен быть pageview
  await sleep(200)
  await page.goBack(); await sleep(300)    // popstate -> /... back
  // ручное API
  await page.evaluate(() => { WexMonitoring.track('manual', { n: 5, nested: { a: 1 } }); WexMonitoring.identify('user-42', { plan: 'pro' }) })
  await sleep(300)
  // уход со страницы: beacon
  const p2 = await ctx.newPage()
  await page.close()           // pagehide
  await sleep(1500)
  const ev = await events()
  const by = (t) => ev.filter(e => e.type === t)
  console.log('types:', JSON.stringify(ev.reduce((a, e) => (a[e.type] = (a[e.type] || 0) + 1, a), {})))

  const pv = by('pageview')
  ok(pv.length === 3, `pageview x3 (hard + soft + back), got ${pv.length}: ${pv.map(p => p.nav + ':' + p.path).join(', ')}`)
  ok(pv[0] && pv[0].nav === 'hard' && pv[0].utm && pv[0].utm.source === 'news' && pv[0].ns === 1, 'hard pageview: utm + new session')
  ok(pv[0] && !/\?/.test(pv[0].path), 'query не попал в path')
  ok(pv[1] && pv[1].path === '/pricing' && pv[1].nav === 'soft' && pv[1].title === 'Pricing', 'SPA pageview /pricing, title подхвачен')
  ok(by('leave').some(l => l.reason === 'nav' && l.final), 'leave при SPA-навигации')
  ok(by('leave').some(l => l.reason === 'unload'), 'leave при закрытии вкладки (beacon)')
  const cl = by('click')
  ok(cl.length >= 5, `клики: ${cl.length}`)
  ok(cl.every(c => c.sel && c.x != null && c.dw && c.rx >= 0), 'у кликов есть selector/координаты/размеры страницы')
  ok(!JSON.stringify(ev).includes('my-password-123'), 'значения полей не утекают')
  ok(!JSON.stringify(ev).includes('SECRET'), 'query внешних ссылок обрезан')
  ok(by('outbound').length === 1 && by('outbound')[0].host === 'example.org', 'outbound')
  const evs = by('event').map(e => e.name)
  ok(['signup', 'subscribe', 'from_view', 'manual'].every(n => evs.includes(n)), 'события: ' + evs.join(','))
  const sg = by('event').find(e => e.name === 'signup'); ok(sg && sg.props.plan === 'pro', 'w-track вычислил props из state')
  const sb = by('event').find(e => e.name === 'subscribe'); ok(sb && sb.props.plan === 'pro', 'data-track props')
  const mn = by('event').find(e => e.name === 'manual'); ok(mn && mn.props.n === 5 && typeof mn.props.nested === 'string', 'props санитизированы')
  ok(by('move').length >= 1 && by('move')[0].pts.length >= 5, `move chunks: ${by('move').length}, pts ${by('move').reduce((a, m) => a + m.pts.length, 0)}`)
  ok(by('rage').length >= 1, 'rage click')
  ok(by('dead').length >= 1, 'dead click')
  ok(by('scroll').map(s => s.depth).includes(100), 'scroll depth 100')
  ok(by('error').some(e => /demo boom/.test(e.message)), 'JS-ошибка')
  ok(by('identify').length === 1 && ev.some(e => e.uid === 'user-42'), 'identify -> uid')
  const bids = new Set(ev.map(e => e.sid)); ok(bids.size === 1, 'одна сессия')
  ok(by('vitals').length >= 1, 'vitals: ' + JSON.stringify(by('vitals')[0] && { ...by('vitals')[0], ua: undefined, env: undefined }))
  ok(errors.filter(e => !/demo boom|Failed to load resource|ERR_/.test(e)).length === 0, 'нет ошибок в консоли: ' + JSON.stringify(errors))
  await browser.close(); srv.kill()
  console.log(fails ? `\n${fails} FAILED` : '\nALL PASS')
  process.exit(fails ? 1 : 0)
})().catch(e => { console.error(e); process.exit(2) })
