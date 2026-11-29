// Формы/степпер/корзина/модалка/слои: сценарий «бросили на оплате» + «оплатили» на shop.html
const { chromium } = require('playwright')
const { spawn } = require('child_process')
const ROOT = process.argv[2], PORT = 3118
const sleep = (ms) => new Promise(r => setTimeout(r, ms))
let fails = 0
const ok = (c, m) => { console.log((c ? 'PASS ' : 'FAIL ') + m); if (!c) fails++ }
;(async () => {
  const srv = spawn('node', [ROOT + '/src/plugins/monitoring/server-example/collector.js', PORT, ROOT], { stdio: 'ignore', env: { ...process.env, WEXM_DATA: '/tmp/forms-test.ndjson' } })
  require('fs').rmSync('/tmp/forms-test.ndjson', { force: true })
  await sleep(600)
  const url = `http://localhost:${PORT}/src/plugins/monitoring/demo/shop.html`
  const events = async () => (await fetch(`http://localhost:${PORT}/api/events`)).json()
  const b = await chromium.launch()
  const errors = []
  // ── сессия A: бросили на шаге «Оплата» закрыв модалку
  let ctx = await b.newContext({ viewport: { width: 1280, height: 800 } }); let p = await ctx.newPage()
  p.on('pageerror', e => errors.push(e.message))
  await p.goto(url); await sleep(400)
  await p.click('#add-1'); await sleep(100); await p.click('#add-3'); await sleep(100); await p.click('#add-1'); await sleep(400)
  await p.click('#cartbtn'); await sleep(250); await p.click('#next'); await sleep(250)
  await p.fill('#f-name', 'Secret Ivan'); await p.fill('#f-email', 'ivan@secret.test'); await p.fill('#f-addr', 'Hidden street 5'); await p.click('#f-city'); await sleep(150)
  await p.click('#next'); await sleep(250)
  await p.fill('#f-card', '4111111111111111'); await sleep(100)
  await p.click('#close'); await sleep(500)
  await p.close(); await ctx.close(); await sleep(900)
  // ── сессия B: оплатили; корзина восстановлена из storage после reload
  ctx = await b.newContext({ viewport: { width: 1280, height: 800 } }); p = await ctx.newPage()
  await p.goto(url); await sleep(300); await p.click('#add-2'); await sleep(300)
  await p.reload(); await sleep(500)          // storage -> cart остаётся
  await p.click('#cartbtn'); await sleep(200); await p.click('#next'); await sleep(200)
  await p.fill('#f-name', 'A'); await p.fill('#f-email', 'a@b.c'); await p.fill('#f-addr', 'x'); await p.fill('#f-city', 'y'); await p.click('#next'); await sleep(200)
  await p.fill('#f-card', '1'); await p.fill('#f-exp', '1'); await p.fill('#f-cvc', '1'); await p.click('#next'); await sleep(200)
  await p.check('#f-agree'); await p.click('#pay'); await sleep(900)
  await p.close(); await ctx.close(); await sleep(900)

  const ev = await events(); const by = (t) => ev.filter(e => e.type === t)
  const sids = [...new Set(ev.map(e => e.sid))]
  const A = ev.filter(e => e.sid === ev.find(x => x.type === 'form').sid)
  const fa = A.filter(e => e.type === 'form')
  console.log('A stages:', fa.map(e => e.stage + (e.step ? ':' + e.step : '') + (e.to ? '>' + e.to : '')).join(' '))
  ok(fa[0].stage === 'view' && fa[0].step === 1 && fa[0].stepName === 'Корзина' && fa[0].steps === 4, 'степпер: view шага 1, имя шага, total=4')
  const steps = fa.filter(e => e.stage === 'step')
  ok(steps.length === 2 && steps[0].to === 2 && steps[1].to === 3 && steps[1].dir === 'next', 'переходы 1→2→3 зафиксированы')
  const s2 = steps[1].fields
  ok(s2.length === 6 && ['name', 'email', 'phone', 'address', 'city', 'zip'].every(k => s2.some(f => f.k === k)), 'на шаге 2 видны ВСЕ поля, включая нетронутые')
  const g = (k) => s2.find(f => f.k === k)
  ok(g('name').fl === 1 && g('address').fl === 1 && g('city').fl === 0 && g('city').foc === 1 && g('phone').foc === 0 && g('phone').fl === 0, 'заполнено/не заполнено/тронуто без ввода/не тронуто')
  ok(g('name').rq === 1 && g('phone').rq === 0, 'обязательность полей')
  const leave = fa.find(e => e.stage === 'leave')
  ok(leave && leave.step === 3 && leave.last === 'card' && leave.fields.find(f => f.k === 'card').fl === 1 && leave.fields.find(f => f.k === 'cvc').fl === 0, 'брошено на шаге 3, последнее поле card, cvc пустое')
  ok(leave && ['removed', 'modal'].includes(leave.why), 'причина ухода: ' + (leave && leave.why))
  const dump = JSON.stringify(ev)
  ok(!/Secret Ivan|ivan@secret|Hidden street|4111111111111111/.test(dump), 'значения полей нигде не утекли')
  ok(by('modal').filter(m => m.key === 'cart-modal' && m.action === 'open').length === 2 && by('modal').some(m => m.action === 'close' && m.dur > 0), 'модалка: open/close + длительность')
  const lc = by('click').filter(c => c.lay === 'cart-modal')
  ok(lc.length >= 6 && lc.every(c => c.fx === 1 && c.vx != null && c.vy != null), 'клики в модалке: слой, fixed, viewport-координаты (' + lc.length + ')')
  ok(by('click').some(c => c.lay === 'header' && c.sel === '#cartbtn'), 'клик по fixed-шапке в слое header')
  // корзина
  const cs = by('state').filter(e => e.name === 'cart')
  ok(cs.some(e => e.val.n === 2 && e.val.qty === 3 && e.val.value === 6300), 'cart snapshot: 2 позиции, qty 3, 6300')
  const adds = by('event').filter(e => e.name === 'cart_add' && e.sid === A[0].sid)
  ok(adds.length === 3 && adds.filter(a => a.props.id === '1').length === 2, 'cart_add ×3 (товар 1 дважды)')
  const addT = Math.max(...adds.map(a => a.ts)), openT = by('modal').find(m => m.sid === A[0].sid && m.action === 'open').ts
  ok(addT < openT, 'cart_add датирован моментом изменения (раньше открытия корзины)')
  // сессия B
  const B = ev.filter(e => e.sid !== A[0].sid)
  ok(B.some(e => e.type === 'form' && e.stage === 'done' && e.props && e.props.value === 3900), 'formDone с value')
  ok(B.some(e => e.type === 'event' && e.name === 'purchase'), 'purchase')
  const bf = B.filter(e => e.type === 'form')
  ok(!bf.some(e => e.stage === 'leave' && !e.sub && e.step < 4), 'у оплаченной формы нет ложного «leave»: ' + bf.map(e => e.stage).join(','))
  ok(by('state').filter(e => e.sid === B[0].sid && e.name === 'cart').some(e => e.val.n === 1), 'корзина из storage восстановлена после reload')
  ok(errors.length === 0, 'нет ошибок на странице: ' + errors.join(';'))
  await b.close(); srv.kill()
  console.log(fails ? `\n${fails} FAILED` : '\nALL PASS'); process.exit(fails ? 1 : 0)
})().catch(e => { console.error(e); process.exit(2) })
