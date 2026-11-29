// Минимальный приёмник для wex-monitoring.js (референс протокола, не продакшен).
//   node collector.js [port] [static-root]
// POST /api/collect  — принимает пачку (Content-Type: text/plain, тело JSON), пишет NDJSON в events.ndjson
// GET  /api/events   — все принятые события (для отладки)
// GET  /*            — статика из static-root (чтобы открыть demo/index.html на одном origin)
// Дедуп по bid, ответ 204. Для продакшена: валидация site, лимиты размера, rate-limit, UA/гео на сервере.
const http = require('http'), fs = require('fs'), path = require('path')
const PORT = +process.argv[2] || 3000
const ROOT = path.resolve(process.argv[3] || path.join(__dirname, '..', '..', '..', '..'))
const FILE = process.env.WEXM_DATA || path.join(__dirname, 'events.ndjson')   // NDJSON-файл; при старте подгружается
const seen = new Set()
const events = []
try { fs.readFileSync(FILE, 'utf8').split('\n').filter(Boolean).forEach((l) => events.push(JSON.parse(l))) } catch (e) { /* файла ещё нет */ }
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.json': 'application/json', '.css': 'text/css' }

http.createServer((req, res) => {
  const url = new URL(req.url, 'http://x')
  res.setHeader('Access-Control-Allow-Origin', '*')
  res.setHeader('Access-Control-Allow-Headers', 'content-type')
  if (req.method === 'OPTIONS') { res.writeHead(204); return res.end() }

  if (url.pathname === '/api/collect' && req.method === 'POST') {
    let body = '', size = 0
    req.on('data', (c) => { size += c.length; if (size > 128 * 1024) req.destroy(); else body += c })
    req.on('end', () => {
      let b
      try { b = JSON.parse(body) } catch (e) { res.writeHead(400); return res.end() }
      if (!b || b.v !== 1 || !Array.isArray(b.events)) { res.writeHead(400); return res.end() }
      if (seen.has(b.bid)) { res.writeHead(204); return res.end() }   // повторная доставка (retry / beacon)
      seen.add(b.bid)
      const ua = req.headers['user-agent']
      for (const ev of b.events) {
        const row = { site: b.site, vid: b.vid, sid: b.sid, uid: b.uid, env: b.env, ua, ...ev }
        events.push(row)
        fs.appendFileSync(FILE, JSON.stringify(row) + '\n')
      }
      res.writeHead(204); res.end()
    })
    return
  }
  if (url.pathname === '/api/events') { res.writeHead(200, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify(events)) }
  if (url.pathname === '/api/reset') { events.length = 0; seen.clear(); try { fs.unlinkSync(FILE) } catch (e) {} res.writeHead(204); return res.end() }

  // статика; любой неизвестный путь без расширения отдаёт demo (имитация SPA-fallback)
  let p = path.join(ROOT, decodeURIComponent(url.pathname))
  if (!p.startsWith(ROOT)) { res.writeHead(403); return res.end() }
  if (!fs.existsSync(p) || fs.statSync(p).isDirectory()) p = path.join(ROOT, 'src/plugins/monitoring/demo/index.html')
  if (!fs.existsSync(p)) { res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }); return res.end('not found: ' + url.pathname) }   // нет ни файла, ни fallback — не падаем
  res.writeHead(200, { 'Content-Type': MIME[path.extname(p)] || 'application/octet-stream' })
  fs.createReadStream(p).on('error', () => res.end()).pipe(res)
}).listen(PORT, () => console.log(`collector: http://localhost:${PORT}  (static: ${ROOT})`))