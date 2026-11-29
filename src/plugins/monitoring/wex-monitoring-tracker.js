/*!
* Wex Monitoring: лёгкая first-party аналитика для фронта (идея Umami/Matomo + поведение курсора как у Clarity/Hotjar).
* Работает и без Wex (чистый JS, ноль зависимостей). Если на странице есть Wex — добавляет директиву w-track и view.plugin().
*
*   <script src="wex-monitoring-tracker.js" data-endpoint="/api/collect" data-site="my-site" defer></script>
*   или вручную:  WexMonitoring.init({ endpoint: '/api/collect', site: 'my-site' })
*
* Что собирается (всё отключаемо):
*   pageview (+SPA через history API / popstate / hashchange), UTM, referrer, время на странице (общее/активное),
*   клики (селектор, координаты страницы + внутри элемента, слой/модалка), outbound/download, rage/dead clicks,
*   формы и степперы (поля, время, правки, ошибки, что не заполнено, где бросили), модалки, слежение за state/storage (корзина),
*   движение курсора (семплированный путь для heatmap), глубина скролла, JS-ошибки, Web Vitals, custom events.
*
* Приватность: без cookie; значения полей форм не читаются; DNT/GPC уважаются; consent-режим; optOut().
* Транспорт: пачки JSON (Content-Type: text/plain, без CORS-preflight), sendBeacon при уходе, retry с backoff, офлайн-буфер.
*
* API:  init(opts) · pageview(path?, title?) · track(name, props?) · identify(id, traits?) · captureError(err, ctx?)
*       watch(name, getter, opts) · watchStorage(key) · cart(getter) · bindStep(form, getter) · formStep/formDone/formFail · modal(key, action)
*       flush() · optIn() · optOut() · isActive() · destroy() · plugin(opts)  — для view.plugin(...)
* Протокол: см. PROTOCOL.MD рядом.
*/

const VERSION = "0.2.0";
const win = typeof window !== "undefined" ? window : null;
const doc = win && win.document;
const nav = win && win.navigator;
const noop = () => {};

// ───────────────────────── настройки ─────────────────────────
const DEFAULTS = {
	endpoint: "/api/collect",
	site: "",
	storage: "local",          // 'local' | 'session' | 'memory': где хранить id посетителя/сессии
	autoPageview: true,
	spa: true,                 // pushState / replaceState / popstate
	hash: false,               // считать смену #hash навигацией (для hash-роутеров)
	keepQuery: false,          // false: в path только pathname (query может содержать токены)
	clicks: true,
	outbound: true,
	downloads: true,
	rage: true,
	dead: true,
	cursor: { move: true, interval: 100, minDist: 12, maxPoints: 400 }, // false — выключить; move:false — только клики
	moveSample: 1,             // доля сессий, в которых пишем движение (0..1)
	scroll: true,
	errors: true,
	vitals: true,
	forms: true,               // поля/шаги/брошенные формы (без значений)
	modals: true,              // открытие/закрытие модалок (Bootstrap / w-modal)
	respectDNT: true,          // DNT / Global Privacy Control
	consent: false,            // true: ничего не собираем до optIn()
	sample: 1,                 // доля сессий вообще (0..1)
	domains: null,             // ['example.com'] — собирать только на этих hostname
	ignorePaths: [],           // строки (префикс) или RegExp
	downloadExt: "pdf|zip|rar|7z|gz|tar|dmg|exe|msi|apk|docx?|xlsx?|pptx?|csv|mp3|mp4|mov|avi",
	batchSize: 20,
	flushInterval: 5000,
	maxQueue: 500,
	sessionTimeout: 30 * 60 * 1000,
	engagedIdle: 10000,        // сколько мс после последнего действия считаем «активным временем»
	beforeSend: null,          // (event) => event | false
	debug: false,
};
const MAX_BODY = 60000;        // лимит keepalive/sendBeacon ~64KB
const MAX_STORED = 100000;     // офлайн-буфер, символов

// ───────────────────────── утилиты ─────────────────────────
const isObj = (v) => v && typeof v === "object" && !Array.isArray(v);
const now = () => Date.now();
const clip = (s, n) => (s == null ? s : String(s).length > n ? String(s).slice(0, n) : String(s));
const merge = (base, over) => {
	const out = Object.assign({}, base);
	for (const k in over || {}) {
		const v = over[k];
		out[k] = isObj(v) && isObj(base[k]) ? merge(base[k], v) : v;
	}
	return out;
};
const rid = (n = 16) => {
	try {
		const a = new Uint8Array(n);
		win.crypto.getRandomValues(a);
		return Array.from(a, (b) => (b % 36).toString(36)).join("");
	} catch (e) {
		let s = "";
		while (s.length < n) s += Math.random().toString(36).slice(2);
		return s.slice(0, n);
	}
};
// Простые хранилища с fallback в память (private mode, запрет storage)
const mem = {};
const makeStore = (kind) => {
	let st = null;
	try {
		st = kind === "session" ? win.sessionStorage : kind === "local" ? win.localStorage : null;
		if (st) { st.setItem("__wexm", "1"); st.removeItem("__wexm"); }
	} catch (e) { st = null; }
	return {
		get: (k) => { try { return st ? st.getItem(k) : mem[k] == null ? null : mem[k]; } catch (e) { return null; } },
		set: (k, v) => { try { st ? st.setItem(k, v) : (mem[k] = v); } catch (e) { mem[k] = v; } },
		del: (k) => { try { st ? st.removeItem(k) : delete mem[k]; } catch (e) { delete mem[k]; } },
	};
};
const jparse = (s, d) => { try { return s ? JSON.parse(s) : d; } catch (e) { return d; } };

// «127.0.0.1:3000/api/collect» или «localhost:3000/api/collect» без http:// браузер считает ОТНОСИТЕЛЬНЫМ путём (→ 404 на своём сайте).
// Добавляем схему страницы. Обычные относительные пути ('/api/collect', 'api/collect') и полные URL не трогаем.
function normalizeEndpoint(u) {
	u = String(u || "").trim();
	if (/^(?:localhost|\d{1,3}(?:\.\d{1,3}){3}|[a-z0-9-]+(?:\.[a-z0-9-]+)*:\d+)(?::\d+)?(?:\/|$)/i.test(u) && !/^[a-z][a-z0-9+.-]*:\/\//i.test(u)) {
		const fixed = (/^https?:$/.test(win.location.protocol) ? win.location.protocol : "http:") + "//" + u;
		try { console.warn("[wexm] endpoint без схемы «" + u + "» → «" + fixed + "». Укажите полный адрес с http(s)://"); } catch (e) { /* ignore */ }
		return fixed;
	}
	return u;
}

// ───────────────────────── состояние ─────────────────────────
let cfg = null;               // активная конфигурация
let store = null;             // хранилище id
let persist = null;           // localStorage для опт-аута и офлайн-буфера (всегда local, если доступен)
let started = false;
let page = null;              // текущая «страница» (pageview-инстанс)
let firstPage = null;         // страница жёсткой загрузки (для vitals)
let session = null;
let visitorId = null;
let userId = null;
let queue = [];
let flushTimer = null;
let pre = [];                 // вызовы API до init()
const cleanups = [];
const drains = [];            // функции, сливающие буферы (движение курсора) перед отправкой
let navSeq = 0;               // растёт при каждой навигации (для dead-click)
let lastActivity = 0;
let visible = true;
let optedOut = false;
let consented = false;
let sampled = true;
let pendingFresh = false;     // сессия создана в start(): отметим её в первом pageview (ns:1)
let tsOverride = 0;           // время изменения для событий, отправленных с задержкой (watch)
let flushing = false;         // защита от вложенного flush (drain -> emit -> flush)
let unloading = false;

const log = (...a) => { if (cfg && cfg.debug) console.log("%c[wexm]", "color:#6366f1", ...a); };

const dntOn = () => {
	if (!cfg.respectDNT) return false;
	const w = win;
	return nav.doNotTrack === "1" || w.doNotTrack === "1" || nav.msDoNotTrack === "1" || nav.globalPrivacyControl === true;
};
const hostOk = () => !cfg.domains || cfg.domains.indexOf(win.location.hostname) !== -1;
const pathIgnored = (p) => (cfg.ignorePaths || []).some((r) => (r instanceof RegExp ? r.test(p) : p.indexOf(r) === 0));
const active = () => !!cfg && started && !optedOut && sampled && hostOk() && !dntOn() && (!cfg.consent || consented);

// ───────────────────────── идентификация и сессия ─────────────────────────
function loadVisitor() {
	let v = store.get("wexm:vid");
	if (!v) { v = rid(16); store.set("wexm:vid", v); }
	visitorId = v;
	userId = store.get("wexm:uid") || null;
}
// Сессия живёт, пока между действиями меньше sessionTimeout; общая для вкладок (при storage=local)
function touchSession(isNew) {
	const t = now();
	let s = jparse(store.get("wexm:s"), null) || session;
	let fresh = false;
	if (!s || t - s.last > cfg.sessionTimeout) {
		s = { id: rid(16), start: t, last: t, n: 0, on: Math.random() < cfg.sample, mv: Math.random() < cfg.moveSample };
		fresh = true;
	}
	s.last = t;
	session = s;
	sampled = s.on;
	if (fresh || t - (touchSession.w || 0) > 3000 || isNew) { store.set("wexm:s", JSON.stringify(s)); touchSession.w = t; }
	return fresh;
}

// ───────────────────────── очередь и транспорт ─────────────────────────
function envelope(events) {
	const d = doc.documentElement;
	return {
		v: 1, site: cfg.site, vid: visitorId, sid: session && session.id, uid: userId || undefined,
		bid: rid(10), sent: now(), sdk: "wexm/" + VERSION,
		env: {
			sw: win.screen && win.screen.width, sh: win.screen && win.screen.height,
			vw: win.innerWidth, vh: win.innerHeight, dpr: win.devicePixelRatio || 1,
			lang: nav.language, tz: (() => { try { return Intl.DateTimeFormat().resolvedOptions().timeZone; } catch (e) { return undefined; } })(),
			touch: "ontouchstart" in win || nav.maxTouchPoints > 0 ? 1 : 0,
			conn: nav.connection && nav.connection.effectiveType, host: win.location.hostname,
		},
		events,
	};
}

function emit(type, data, forPage) {
	if (!active()) return;
	const p = forPage || page;
	const ev = Object.assign({ type, ts: tsOverride || now(), pid: p && p.id, path: p && p.path }, data);
	if (cfg.beforeSend) {
		try { const r = cfg.beforeSend(ev); if (r === false) return; if (isObj(r)) Object.assign(ev, r); } catch (e) { /* ignore */ }
	}
	queue.push(ev);
	log(type, ev);
	if (queue.length > cfg.maxQueue) queue.splice(0, queue.length - cfg.maxQueue);
	if (flushing) return;
	if (queue.length >= cfg.batchSize) flush(); else if (!flushTimer) flushTimer = setTimeout(() => flush(), cfg.flushInterval);
}

function stash(body) {
	if (!persist) return;
	const arr = jparse(persist.get("wexm:q"), []);
	arr.push(body);
	let total = 0;
	const keep = [];
	for (let i = arr.length - 1; i >= 0; i--) { total += arr[i].length; if (total > MAX_STORED) break; keep.unshift(arr[i]); }
	persist.set("wexm:q", JSON.stringify(keep));
}
function unstash() {
	if (!persist) return [];
	const arr = jparse(persist.get("wexm:q"), []);
	persist.del("wexm:q");
	return arr;
}

function post(body, unload, attempt) {
	attempt = attempt || 0;
	if (nav.onLine === false) return stash(body);
	if (unload && nav.sendBeacon) {
		let ok = false;
		try { ok = nav.sendBeacon(cfg.endpoint, new Blob([body], { type: "text/plain;charset=UTF-8" })); } catch (e) { /* ignore */ }
		if (!ok) stash(body);
		return;
	}
	if (!win.fetch) { // совсем старые браузеры
		try { const x = new XMLHttpRequest(); x.open("POST", cfg.endpoint, true); x.setRequestHeader("Content-Type", "text/plain;charset=UTF-8"); x.send(body); } catch (e) { stash(body); }
		return;
	}
	win.fetch(cfg.endpoint, {
		method: "POST", body, keepalive: body.length < MAX_BODY, credentials: "omit", mode: "cors",
		headers: { "Content-Type": "text/plain;charset=UTF-8" },
	}).then((r) => {
		// 4xx (кроме 408/429) — повтор бессмысленен, батч отбрасываем
		if (r.status >= 500 || r.status === 408 || r.status === 429) throw new Error("http " + r.status);
	}).catch(() => {
		if (attempt >= 3) return stash(body);
		const delay = Math.min(30000, 1000 * Math.pow(2, attempt)) * (0.7 + Math.random() * 0.6);
		setTimeout(() => post(body, false, attempt + 1), delay);
	});
}

// Делит пачку так, чтобы тело влезало в MAX_BODY
function send(events, unload) {
	if (!events.length) return;
	const body = JSON.stringify(envelope(events));
	if (body.length > MAX_BODY && events.length > 1) {
		const h = events.length >> 1;
		send(events.slice(0, h), unload);
		send(events.slice(h), unload);
		return;
	}
	post(body, unload);
}

function flush(unload) {
	clearTimeout(flushTimer);
	flushTimer = null;
	flushing = true;
	drains.forEach((d) => { try { d(); } catch (e) { /* ignore */ } });
	flushing = false;
	if (!queue.length) return;
	const events = queue;
	queue = [];
	send(events, unload);
}

function resendStashed() {
	if (!active() || nav.onLine === false) return;
	unstash().forEach((b) => post(b, false, 0));
}

// ───────────────────────── страница ─────────────────────────
function cleanPath(loc) {
	let p = loc.pathname || "/";
	if (cfg.hash && loc.hash && loc.hash.length > 1) p += loc.hash;
	if (cfg.keepQuery && loc.search) p += loc.search;
	return clip(p, 500);
}
const stripUrl = (u) => {
	try { const a = new URL(u, win.location.href); return clip(a.origin + a.pathname, 500); } catch (e) { return clip(u, 500); }
};
function utmFrom(search) {
	const out = {};
	try {
		const sp = new URLSearchParams(search);
		["source", "medium", "campaign", "term", "content"].forEach((k) => { const v = sp.get("utm_" + k); if (v) out[k] = clip(v, 100); });
	} catch (e) { /* ignore */ }
	return Object.keys(out).length ? out : undefined;
}
const docHeight = () => Math.max(doc.body ? doc.body.scrollHeight : 0, doc.documentElement.scrollHeight);
const docWidth = () => Math.max(doc.body ? doc.body.scrollWidth : 0, doc.documentElement.scrollWidth);
const scrollPct = () => {
	const h = docHeight();
	if (!h) return 0;
	const y = (win.pageYOffset || doc.documentElement.scrollTop || 0) + win.innerHeight;
	return Math.min(100, Math.round((y / h) * 100));
};

function startPage(kind, ref, override) {
	const loc = win.location;
	const path = override ? clip(override, 500) : cleanPath(loc);
	if (pathIgnored(path)) { page = { id: rid(10), path, ignored: true, start: now(), visibleMs: 0, engagedMs: 0, lastTick: now(), maxScroll: 0, marks: {}, errors: 0, key: pageKey(), pathname: loc.pathname }; return; }
	const fresh = touchSession() || pendingFresh;
	pendingFresh = false;
	session.n++;
	store.set("wexm:s", JSON.stringify(session));
	page = {
		id: rid(10), path, start: now(), visibleMs: 0, engagedMs: 0, lastTick: now(), maxScroll: scrollPct(),
		marks: {}, errors: 0, key: pageKey(), pathname: loc.pathname, kind,
	};
	if (!firstPage) firstPage = page;
	lastActivity = now();
	page.pv = active();   // ушёл ли pageview (до optIn при consent=true — нет)
	emit("pageview", {
		title: clip(doc.title, 200), ref: ref != null ? ref : doc.referrer ? stripUrl(doc.referrer) : undefined,
		utm: utmFrom(loc.search), nav: kind, ns: fresh ? 1 : undefined, n: session.n,
	});
}
const pageKey = () => {
	const l = win.location;
	return l.pathname + (cfg.keepQuery ? l.search : "") + (cfg.hash ? l.hash : "");
};

function tick() {
	if (!page) return;
	const t = now();
	const d = Math.min(t - page.lastTick, 2000);
	page.lastTick = t;
	if (visible) {
		page.visibleMs += d;
		if (t - lastActivity <= cfg.engagedIdle) page.engagedMs += d;
	}
}
function snapshot() {
	tick();
	return { dur: Math.round(page.visibleMs), eng: Math.round(page.engagedMs), scroll: page.maxScroll, total: now() - page.start };
}
function endPage(reason) {
	if (!page || page.ignored) { page = null; return; }
	drains.forEach((d) => { try { d(); } catch (e) { /* ignore */ } });
	leaveForms(reason);
	emit("leave", Object.assign({ reason, final: 1 }, snapshot()), page);
	page = null;
}

// ───────────────────────── SPA-навигация ─────────────────────────
let navTimer = null;
function onNav(kind) {
	navSeq++;
	clearTimeout(navTimer);
	// ждём, пока роутер отрисует вью и поставит title
	navTimer = setTimeout(() => checkNav(kind), 60);
}
function checkNav(kind) {
	if (!started || !page) return;
	const same = win.location.pathname === page.pathname;
	if (kind === "replaceState" && same) return;   // replaceState без смены пути — не навигация (фильтры/query)
	if (pageKey() === page.key) return;
	const prev = page.path;
	endPage("nav");
	startPage(kind === "popstate" ? "back" : "soft", prev);
}
function hookHistory() {
	["pushState", "replaceState"].forEach((m) => {
		const orig = win.history[m];
		const wrapped = function () { const r = orig.apply(this, arguments); try { onNav(m); } catch (e) { /* ignore */ } return r; };
		win.history[m] = wrapped;
		cleanups.push(() => { if (win.history[m] === wrapped) win.history[m] = orig; });
	});
	listen(win, "popstate", () => onNav("popstate"));
	if (cfg.hash) listen(win, "hashchange", () => onNav("hashchange"));
}

function listen(target, ev, fn, opts) {
	target.addEventListener(ev, fn, opts);
	cleanups.push(() => target.removeEventListener(ev, fn, opts));
}

// ───────────────────────── селекторы / элементы ─────────────────────────
const INTERACTIVE = 'a[href],button,input,select,textarea,summary,label,[role="button"],[role="link"],[role="tab"],[role="menuitem"],[tabindex],[data-track]';
const esc = (s) => (win.CSS && win.CSS.escape ? win.CSS.escape(s) : String(s).replace(/[^\w-]/g, "\\$&"));
const noisyClass = (c) => /\d{3,}|^(is-|has-|js-|active$|show$|open$|hover|focus|ng-|wex-)/i.test(c) || c.length > 30;

function selectorOf(el) {
	const parts = [];
	for (let n = el, depth = 0; n && n.nodeType === 1 && n !== doc.documentElement && depth < 6; n = n.parentElement, depth++) {
		const stable = n.getAttribute("data-testid") || n.getAttribute("data-track");
		if (n.id && !/\d{4,}/.test(n.id)) { parts.unshift("#" + esc(n.id)); break; }
		let s = n.localName;
		if (stable) s += '[data-' + (n.getAttribute("data-testid") ? "testid" : "track") + '="' + clip(stable, 40) + '"]';
		else {
			const cls = Array.from(n.classList || []).filter((c) => !noisyClass(c)).slice(0, 2);
			if (cls.length) s += "." + cls.map(esc).join(".");
			const p = n.parentElement;
			if (p && n.localName !== "body") {
				const same = Array.from(p.children).filter((c) => c.localName === n.localName);
				if (same.length > 1) s += ":nth-of-type(" + (same.indexOf(n) + 1) + ")";
			}
		}
		parts.unshift(s);
	}
	return clip(parts.join(">"), 240);
}
const maskText = (t) => t.replace(/[\w.+-]+@[\w-]+\.[\w.-]+/g, "***").replace(/\d{5,}/g, "***");
function textOf(el) {
	if (!el || /^(input|textarea|select)$/i.test(el.localName)) return undefined;
	if (!el.matches('a,button,summary,label,[role="button"],[role="link"],[role="tab"],[role="menuitem"],[data-track-text]')) return undefined;
	const t = (el.getAttribute("aria-label") || el.textContent || "").replace(/\s+/g, " ").trim();
	return t ? clip(maskText(t), 40) : undefined;
}
const ignored = (el) => !!(el && el.closest && el.closest("[data-wexm-ignore]"));

// ───────────────────────── клики и курсор ─────────────────────────
const recentClicks = [];
let lastRage = 0;

function propsOf(el) {
	const out = {};
	Array.prototype.forEach.call(el.attributes, (a) => {
		if (a.name.indexOf("data-track-") === 0 && a.name !== "data-track-text") out[a.name.slice(11)] = clip(a.value, 200);
	});
	return out;
}

// Клик внутри fixed-слоя (модалка, шапка) или диалога: координаты страницы тут не годятся → пишем vx/vy и имя слоя
function layerOf(t) {
	let fixed = false, lay = null;
	for (let n = t, i = 0; n && n.nodeType === 1 && n !== doc.documentElement && i < 14; n = n.parentElement, i++) {
		const named = n.getAttribute("data-wexm-layer");
		if (!lay && (named || n.matches('dialog,[role="dialog"],[aria-modal="true"],.modal'))) lay = n;
		if (!fixed) { try { if (win.getComputedStyle(n).position === "fixed") { fixed = true; if (!lay) lay = n; } } catch (e) { /* ignore */ } }
	}
	if (!fixed && !lay) return null;
	return { fx: fixed ? 1 : undefined, lay: lay ? clip(lay.getAttribute("data-wexm-layer") || (lay.id ? "#" + lay.id : selectorOf(lay)), 80) : "fixed" };
}

function onClick(e) {
	if (!page || page.ignored || !active()) return;
	lastActivity = now();
	const t = e.target && e.target.nodeType === 1 ? e.target : e.target && e.target.parentElement;
	if (!t || ignored(t)) return;
	const inter = t.closest(INTERACTIVE);
	const dt = t.closest("[data-track]");
	const x = Math.round(e.pageX), y = Math.round(e.pageY);
	const r = t.getBoundingClientRect();
	if (cfg.clicks) {
		const L = layerOf(t);
		emit("click", {
			x, y, vx: L ? Math.round(e.clientX) : undefined, vy: L ? Math.round(e.clientY) : undefined, fx: L ? L.fx : undefined, lay: L ? L.lay : undefined, rx: r.width ? Math.round(((e.clientX - r.left) / r.width) * 1000) : 0, ry: r.height ? Math.round(((e.clientY - r.top) / r.height) * 1000) : 0,
			sel: selectorOf(t), tag: t.localName, text: textOf(inter || t), ix: inter ? 1 : 0,
			w: win.innerWidth, h: win.innerHeight, dw: docWidth(), dh: docHeight(),
		});
	}
	// декларативные события: <button data-track="signup" data-track-plan="pro">
	if (dt) emit("event", { name: clip(dt.getAttribute("data-track"), 100), props: propsOf(dt) });
	// outbound / download
	const a = t.closest("a[href]");
	if (a) linkClick(a);
	if (cfg.rage) rageCheck(e, t, x, y);
	if (cfg.dead) deadCheck(t, a, x, y);
}

function linkClick(a) {
	let u;
	try { u = new URL(a.href, win.location.href); } catch (e) { return; }
	if (!/^https?:$/.test(u.protocol)) return;
	const ext = new RegExp("\\.(" + cfg.downloadExt + ")$", "i");
	if (cfg.downloads && (a.hasAttribute("download") || ext.test(u.pathname))) emit("download", { url: clip(u.origin + u.pathname, 500), file: clip(u.pathname.split("/").pop(), 120) });
	else if (cfg.outbound && u.hostname !== win.location.hostname) emit("outbound", { url: clip(u.origin + u.pathname, 500), host: u.hostname });
}

function rageCheck(e, t, x, y) {
	const t0 = now();
	recentClicks.push({ t: t0, x, y });
	while (recentClicks.length && t0 - recentClicks[0].t > 800) recentClicks.shift();
	const near = recentClicks.filter((c) => Math.abs(c.x - x) < 40 && Math.abs(c.y - y) < 40);
	if (near.length >= 3 && t0 - lastRage > 1500) {
		lastRage = t0;
		emit("rage", { x, y, n: near.length, sel: selectorOf(t), tag: t.localName });
	}
}

// Dead click: элемент «выглядит кликабельным», но через 600мс в DOM/URL ничего не изменилось.
function looksClickable(t) {
	if (t.closest('input,select,textarea,label,a[href^="mailto:"],a[href^="tel:"],a[target="_blank"],a[download]')) return false;
	if (t.closest("a[href],button,[role=button],[role=link],[role=tab],[tabindex]")) return true;
	try { return win.getComputedStyle(t).cursor === "pointer"; } catch (e) { return false; }
}
function deadCheck(t, a, x, y) {
	if (!win.MutationObserver || t.closest("[data-wexm-nodead]") || !looksClickable(t)) return;
	const sel = win.getSelection && String(win.getSelection());
	if (sel) return; // пользователь выделяет текст
	const seq = navSeq;
	let changed = false;
	const mo = new win.MutationObserver(() => { changed = true; });
	mo.observe(doc.documentElement, { subtree: true, childList: true, attributes: true, characterData: true });
	const tag = t.localName, s = selectorOf(t), pg = page;
	setTimeout(() => {
		mo.disconnect();
		if (!changed && seq === navSeq && page === pg && !(a && /^#/.test(a.getAttribute("href") || ""))) emit("dead", { x, y, sel: s, tag }, pg);
	}, 600);
}

// Движение курсора: семплируем путь, шлём чанками [dt, x, y] (координаты страницы)
function initCursor() {
	const c = cfg.cursor;
	if (!c || !c.move || (session && !session.mv)) return;
	let buf = [], t0 = 0, lx = -999, ly = -999, lt = 0, idle = null;
	const drain = () => {
		clearTimeout(idle);
		idle = null;
		if (!buf.length || !page || page.ignored) { buf = []; return; }
		emit("move", { t0, pts: buf, w: win.innerWidth, h: win.innerHeight, dw: docWidth(), dh: docHeight() });
		buf = [];
	};
	drains.push(drain);
	listen(doc, "pointermove", (e) => {
		if (e.pointerType === "touch" || !page || page.ignored || !active()) return;
		const t = now();
		lastActivity = t;
		if (t - lt < c.interval) return;
		const x = Math.round(e.pageX), y = Math.round(e.pageY);
		if (Math.abs(x - lx) + Math.abs(y - ly) < c.minDist) return;
		if (page.moves == null) page.moves = 0;
		if (page.moves >= c.maxPoints) return;
		if (e.target && ignored(e.target)) return;
		if (!buf.length) t0 = t;
		buf.push([t - t0, x, y]);
		page.moves++;
		lx = x; ly = y; lt = t;
		if (buf.length >= 60) drain();
		else { clearTimeout(idle); idle = setTimeout(drain, 2000); }
	}, { passive: true, capture: true });
}

// ───────────────────────── скролл ─────────────────────────
function initScroll() {
	let raf = 0;
	listen(win, "scroll", () => {
		if (raf) return;
		raf = win.requestAnimationFrame(() => {
			raf = 0;
			if (!page || page.ignored) return;
			lastActivity = now();
			const p = scrollPct();
			if (p > page.maxScroll) page.maxScroll = p;
			[25, 50, 75, 100].forEach((m) => {
				if (page.maxScroll >= m && !page.marks[m]) { page.marks[m] = 1; emit("scroll", { depth: m }); }
			});
		});
	}, { passive: true });
}

// ───────────────────────── ошибки ─────────────────────────
const seenErr = new Set();
function reportError(data) {
	if (!page || page.errors >= 10) return;
	const key = [data.message, data.line, data.col, data.src].join("|");
	if (seenErr.has(key)) return;
	seenErr.add(key);
	page.errors++;
	emit("error", data);
}
function captureError(err, ctx) {
	const e = err instanceof Error ? err : { message: String(err && err.message || err) };
	reportError(Object.assign({ kind: "manual", message: clip(e.message, 300), stack: clip(e.stack, 1500) }, isObj(ctx) ? { ctx: sanitizeProps(ctx) } : {}));
}
function initErrors() {
	listen(win, "error", (e) => {
		const t = e.target;
		if (t && t !== win && (t.src || t.href)) { reportError({ kind: "resource", tag: t.localName, src: stripUrl(t.src || t.href), message: "resource failed" }); return; }
		reportError({ kind: "js", message: clip(e.message, 300), src: e.filename ? stripUrl(e.filename) : undefined, line: e.lineno, col: e.colno, stack: clip(e.error && e.error.stack, 1500) });
	}, true);
	listen(win, "unhandledrejection", (e) => {
		const r = e.reason;
		reportError({ kind: "promise", message: clip(r && r.message || String(r), 300), stack: clip(r && r.stack, 1500) });
	});
}

// ───────────────────────── Web Vitals ─────────────────────────
function initVitals() {
	const v = {};
	let sent = "";
	const po = (type, cb, extra) => {
		try {
			if (!win.PerformanceObserver || (PerformanceObserver.supportedEntryTypes || []).indexOf(type) === -1) return;
			const o = new PerformanceObserver((l) => cb(l.getEntries()));
			o.observe(Object.assign({ type, buffered: true }, extra));
			cleanups.push(() => o.disconnect());
		} catch (e) { /* ignore */ }
	};
	po("paint", (es) => es.forEach((e) => { if (e.name === "first-contentful-paint") v.fcp = Math.round(e.startTime); }));
	po("largest-contentful-paint", (es) => { const e = es[es.length - 1]; if (e) v.lcp = Math.round(e.renderTime || e.loadTime || e.startTime); });
	// CLS: окна по 5с / разрыв 1с, берём худшее
	let cur = 0, first = 0, last = 0, worst = 0;
	po("layout-shift", (es) => es.forEach((e) => {
		if (e.hadRecentInput) return;
		if (cur && e.startTime - last < 1000 && e.startTime - first < 5000) cur += e.value;
		else { cur = e.value; first = e.startTime; }
		last = e.startTime;
		if (cur > worst) { worst = cur; v.cls = Math.round(worst * 1000) / 1000; }
	}));
	// INP: худшие взаимодействия по interactionId
	const inter = {};
	po("event", (es) => es.forEach((e) => {
		if (!e.interactionId) return;
		if (!inter[e.interactionId] || e.duration > inter[e.interactionId]) inter[e.interactionId] = e.duration;
		const all = Object.keys(inter).map((k) => inter[k]).sort((a, b) => b - a);
		v.inp = Math.round(all[Math.min(all.length - 1, Math.floor(all.length / 50))]);
	}), { durationThreshold: 40 });
	try {
		const n = performance.getEntriesByType("navigation")[0];
		if (n) { v.ttfb = Math.round(n.responseStart); v.navType = n.type; }
	} catch (e) { /* ignore */ }

	const report = () => {
		if (!firstPage || !Object.keys(v).length) return;
		const s = JSON.stringify(v);
		if (s === sent) return;
		sent = s;
		emit("vitals", Object.assign({}, v), firstPage);
	};
	drains.push(() => { if (document.visibilityState === "hidden" || unloading) report(); });
}

// ───────────────────────── custom events ─────────────────────────
function sanitizeProps(p) {
	const out = {};
	let n = 0;
	for (const k in p || {}) {
		if (n++ >= 20) break;
		const v = p[k];
		if (v == null) continue;
		out[clip(k, 40)] = typeof v === "number" || typeof v === "boolean" ? v : clip(typeof v === "object" ? JSON.stringify(v) : v, 200);
	}
	return out;
}
function track(name, props) {
	if (!started) { pre.push(["track", [name, props]]); return; }
	if (!name) return;
	if (!page) startPage("soft");
	emit("event", { name: clip(name, 100), props: isObj(props) ? sanitizeProps(props) : undefined });
}
function identify(id, traits) {
	if (!started) { pre.push(["identify", [id, traits]]); return; }
	userId = id == null ? null : clip(id, 100);
	if (userId) store.set("wexm:uid", userId); else store.del("wexm:uid");
	emit("identify", { traits: isObj(traits) ? sanitizeProps(traits) : undefined });
}
function pageview(path, title) {
	if (!started) { pre.push(["pageview", [path, title]]); return; }
	if (page) endPage("manual");
	if (title) doc.title = title;
	startPage("soft", undefined, path);
}

// ───────────────────────── формы, степперы, модалки ─────────────────────────
// Что пишем: КАКИЕ поля трогали, сколько времени, сколько правок, были ли ошибки валидации, заполнено ли поле (да/нет), на каком шаге
// степпера ушли. Значения полей НЕ читаются и не отправляются.
// Корень формы: <form> или любой контейнер с data-wexm-form="checkout" (степпер из табов, форма в модалке).
// Шаги: панели с data-wexm-step="1" [data-wexm-step-name="Доставка"], либо [aria-current="step"] / [role=tab][aria-selected=true],
//       либо вручную: WexMonitoring.formStep('checkout', 2, { name, total }) / bindStep('checkout', () => state.step).
const forms = new Set();
const ROOT_SEL = "form,[data-wexm-form]";
const FIELD_SEL = "input,select,textarea";
const isField = (el) => !!(el && el.nodeType === 1 && /^(input|select|textarea)$/.test(el.localName) && !/^(hidden|submit|button|reset|image)$/i.test(el.type || ""));
const shown = (el) => !!(el && el.isConnected && el.getClientRects().length);
const slug = (s) => String(s || "").trim().toLowerCase().replace(/\s+/g, "_").replace(/[^\w.\-\[\]]/g, "").slice(0, 40);
const normStep = (n) => { const x = Number(n); return n === "" || n == null || isNaN(x) ? String(n) : x; };

function formNameOf(root) {
	const v = root.getAttribute("data-wexm-form");
	if (v === "false") return null;
	if (v && v !== "true") return clip(v, 60);
	return clip(root.id || root.getAttribute("name") || "form:" + selectorOf(root), 60);
}
function newForm(root, name) {
	return { root, name, fid: rid(8), t0: 0, step: null, stepT: 0, total: root ? +root.getAttribute("data-wexm-steps") || undefined : undefined, fields: new Map(), done: false, submitted: false, ver: 0, sent: 0, cur: null, manual: false, mo: null, timer: null };
}
function getForm(root) {
	if (root.__wexmF) return root.__wexmF;
	if (ignored(root)) return null;
	const name = formNameOf(root);
	if (!name) return null;
	const F = (root.__wexmF = newForm(root, name));
	forms.add(F);
	observeForm(F);
	checkStep(F);
	scanFields(F);
	return F;
}
// для API по имени (форма может ещё не быть в DOM)
function formByName(name, create) {
	let found = null;
	forms.forEach((F) => { if (F.name === name) found = F; });
	if (!found && create) { found = newForm(null, name); forms.add(found); }
	return found;
}

function filled(el, root) {
	if (el.type === "checkbox") return el.checked;
	if (el.type === "radio") {
		if (!el.name || !root) return el.checked;
		try { return !!root.querySelector('input[type="radio"][name="' + esc(el.name) + '"]:checked'); } catch (e) { return el.checked; }
	}
	if (el.type === "file") return !!(el.files && el.files.length);
	if (el.localName === "select") { const o = el.options && el.options[el.selectedIndex]; return el.value !== "" && !(o && o.disabled); }
	return String(el.value == null ? "" : el.value).trim() !== "";
}
function fieldRec(F, el) {
	const n = F.step ? F.step.n : 0;
	let k = el.type === "radio" && el.name ? slug(el.name) : slug(el.getAttribute("data-wexm-field") || el.name || el.id || el.getAttribute("aria-label") || el.placeholder);
	if (!k) k = "f" + (F.root ? Array.prototype.indexOf.call(F.root.querySelectorAll(FIELD_SEL), el) : 0);
	const key = n + "|" + k;
	let r = F.fields.get(key);
	if (!r) {
		const lb = (el.labels && el.labels[0] && el.labels[0].textContent) || el.getAttribute("aria-label") || el.placeholder || "";
		r = { k, t: el.type || el.localName, l: clip(maskText(String(lb).replace(/\s+/g, " ").trim()), 30), foc: 0, ms: 0, chg: 0, inv: 0, fl: 0, rq: 0, s: n, tf: 0, el: null };
		F.fields.set(key, r);
	}
	r.el = el;
	r.fl = filled(el, F.root) ? 1 : 0;
	r.rq = el.required || el.getAttribute("aria-required") === "true" ? 1 : 0;
	return r;
}
// все видимые сейчас поля — чтобы знать и про НЕтронутые (что не заполнено)
function scanFields(F) {
	if (!F.root) return;
	F.root.querySelectorAll(FIELD_SEL).forEach((el) => { if (isField(el) && !el.disabled && shown(el) && !ignored(el)) fieldRec(F, el); });
}
function snapFields(F, stepN) {
	const out = [];
	F.fields.forEach((r) => {
		if (r.s !== stepN) return;
		if (r.el && shown(r.el)) r.fl = filled(r.el, F.root) ? 1 : 0;
		out.push({ k: r.k, t: r.t, l: r.l || undefined, foc: r.foc, ms: r.ms + (r.tf ? now() - r.tf : 0), chg: r.chg, inv: r.inv, fl: r.fl, rq: r.rq });
	});
	return out;
}
function emitForm(F, stage, extra, stepN) {
	const cur = F.step ? F.step.n : 0;
	const data = Object.assign({
		form: F.name, fid: F.fid, stage, step: F.step ? F.step.n : undefined, stepName: F.step ? F.step.name : undefined, steps: F.total,
		dur: F.t0 ? now() - F.t0 : 0, last: F.cur ? F.cur.k : undefined,
	}, extra);
	if (stage === "step" || stage === "submit" || stage === "leave") data.fields = snapFields(F, stepN != null ? stepN : cur);
	F.sent = F.ver;
	emit("form", data);
}
function startForm(F) { if (!F.t0) { F.t0 = now(); emitForm(F, "start"); } }

function detectStep(F) {
	const r = F.root;
	if (!r) return null;
	const panels = r.querySelectorAll("[data-wexm-step]");
	if (panels.length) {
		if (!F.total && panels.length > 1) F.total = panels.length;
		for (let i = 0; i < panels.length; i++) {
			if (shown(panels[i])) return { n: normStep(panels[i].getAttribute("data-wexm-step")), name: clip(panels[i].getAttribute("data-wexm-step-name"), 40) || undefined };
		}
		return null;
	}
	const cur = r.querySelector('[aria-current="step"],[role="tab"][aria-selected="true"],[data-wexm-tab].active');
	if (!cur) return null;
	const group = cur.getAttribute("role") === "tab" ? r.querySelectorAll('[role="tab"]') : cur.parentElement ? cur.parentElement.children : [cur];
	if (!F.total && group.length > 1) F.total = group.length;
	return { n: Array.prototype.indexOf.call(group, cur) + 1, name: clip((cur.textContent || "").replace(/\s+/g, " ").trim(), 40) || undefined };
}
function checkStep(F) {
	if (F.manual) return;
	const s = detectStep(F);
	if (s) applyStep(F, s);
}
function applyStep(F, s) {
	s.n = normStep(s.n);
	const prev = F.step;
	if (prev && prev.n === s.n) { if (!prev.name && s.name) prev.name = s.name; return; }
	if (prev) {
		F.t0 = F.t0 || now();     // переход по шагам — уже взаимодействие
		emitForm(F, "step", { to: s.n, dir: typeof s.n === "number" && typeof prev.n === "number" ? (s.n > prev.n ? "next" : "back") : undefined }, prev.n);
	}
	F.step = { n: s.n, name: s.name };
	F.stepT = now();
	F.cur = null;
	F.ver++;
	if (!prev) emitForm(F, "view");
	setTimeout(() => forms.has(F) && scanFields(F), 60);   // поля нового шага отрисуются чуть позже
}

function observeForm(F) {
	if (!win.MutationObserver || !F.root) return;
	const mo = new win.MutationObserver((recs) => {
		recs.forEach((r) => {
			if (r.type === "attributes" && r.attributeName === "aria-invalid" && isField(r.target) && r.target.getAttribute("aria-invalid") === "true" && r.oldValue !== "true") {
				const rec = fieldRec(F, r.target); rec.inv++; F.ver++;
			}
		});
		clearTimeout(F.timer);
		F.timer = setTimeout(() => { if (!forms.has(F)) return; checkStep(F); scanFields(F); }, 80);
	});
	mo.observe(F.root, { subtree: true, childList: true, attributes: true, attributeOldValue: true, attributeFilter: ["class", "style", "hidden", "aria-hidden", "aria-selected", "aria-current", "aria-invalid"] });
	F.mo = mo;
}

// закрытие/уход: если форму начали и не завершили — это «брошенная» форма (leave); потом экземпляр обнуляем
function closeForm(F, why, hidden) {
	if (F.t0 && !F.done && F.ver !== F.sent) emitForm(F, "leave", { why, sub: F.submitted ? 1 : undefined, hid: hidden ? 1 : undefined });
	if (hidden) return;
	F.fid = rid(8); F.t0 = 0; F.fields = new Map(); F.done = false; F.submitted = false; F.ver = F.sent = 0; F.cur = null; F.step = null;
	if (!F.manual) setTimeout(() => forms.has(F) && checkStep(F), 100);
}
function leaveForms(why, hidden) { forms.forEach((F) => closeForm(F, why, hidden)); }

function initForms() {
	const scan = (node) => {
		if (node.matches && node.matches(ROOT_SEL)) getForm(node);
		if (node.querySelectorAll) node.querySelectorAll(ROOT_SEL).forEach(getForm);
	};
	scan(doc.documentElement);
	const target = (e) => { const t = e.target; return t && t.nodeType === 1 ? t : null; };
	const ctxOf = (e) => {
		const el = target(e);
		if (!isField(el) || ignored(el)) return null;
		const root = el.closest(ROOT_SEL);
		const F = root && getForm(root);
		return F ? { el, F } : null;
	};
	listen(doc, "focusin", (e) => {
		const c = ctxOf(e); if (!c) return;
		startForm(c.F);
		const r = fieldRec(c.F, c.el);
		r.foc++; r.tf = now(); c.F.cur = r; c.F.ver++;
	}, true);
	listen(doc, "focusout", (e) => {
		const c = ctxOf(e); if (!c) return;
		const r = fieldRec(c.F, c.el);
		if (r.tf) { r.ms += now() - r.tf; r.tf = 0; }
		c.F.ver++;
	}, true);
	listen(doc, "input", (e) => { const c = ctxOf(e); if (!c) return; startForm(c.F); fieldRec(c.F, c.el); c.F.cur = c.F.cur || null; c.F.ver++; }, true);
	listen(doc, "change", (e) => { const c = ctxOf(e); if (!c) return; startForm(c.F); const r = fieldRec(c.F, c.el); r.chg++; c.F.cur = r; c.F.ver++; }, true);
	listen(doc, "invalid", (e) => { const c = ctxOf(e); if (!c) return; startForm(c.F); fieldRec(c.F, c.el).inv++; c.F.ver++; }, true);
	listen(doc, "submit", (e) => {
		const t = target(e);
		const F = t && (t.__wexmF || (t.matches("form") ? getForm(t) : null));
		if (!F) return;
		startForm(F); scanFields(F); F.submitted = true; F.ver++;
		emitForm(F, "submit");
	}, true);
	// формы появляются/исчезают (модалка, w-if, SPA-роутер)
	if (win.MutationObserver) {
		const mo = new win.MutationObserver((recs) => {
			recs.forEach((r) => {
				r.addedNodes.forEach((n) => { if (n.nodeType === 1) scan(n); });
				if (forms.size) r.removedNodes.forEach((n) => {
					if (n.nodeType !== 1) return;
					forms.forEach((F) => {
						if (F.root && !F.root.isConnected && (n === F.root || n.contains(F.root))) {
							closeForm(F, "removed", false);
							forms.delete(F); if (F.mo) F.mo.disconnect(); delete F.root.__wexmF;
						}
					});
				});
			});
		});
		mo.observe(doc.documentElement, { childList: true, subtree: true });
		cleanups.push(() => mo.disconnect());
	}
	cleanups.push(() => { forms.forEach((F) => { if (F.mo) F.mo.disconnect(); if (F.root) delete F.root.__wexmF; }); forms.clear(); });
}

// ── API форм ──
function formStep(name, n, opts) {
	if (!started) { pre.push(["formStep", [name, n, opts]]); return; }
	const F = formByName(name, true);
	F.manual = true;
	const o = opts || {};
	if (o.total) F.total = o.total;
	applyStep(F, { n, name: o.name });
}
function formDone(name, props) {
	if (!started) { pre.push(["formDone", [name, props]]); return; }
	const F = formByName(name, true);
	startForm(F);
	F.done = true;
	emitForm(F, "done", isObj(props) ? { props: sanitizeProps(props) } : undefined);
}
function formFail(name, reason) {
	if (!started) { pre.push(["formFail", [name, reason]]); return; }
	const F = formByName(name, true);
	F.done = false; F.submitted = false; F.ver++;
	emitForm(F, "fail", { reason: clip(reason, 100) });
}

// ── модалки: Bootstrap (shown/hidden.bs.modal — их шлёт и w-modal), или вручную modal(key, 'open'|'close')
const modalT = {};
function modal(key, action) {
	if (!started) { pre.push(["modal", [key, action]]); return; }
	if (!key) return;
	if (action === "close") {
		emit("modal", { key: clip(key, 80), action: "close", dur: modalT[key] ? now() - modalT[key] : undefined });
		delete modalT[key];
	} else { modalT[key] = now(); emit("modal", { key: clip(key, 80), action: "open" }); }
}
function initModals() {
	const keyOf = (el) => clip(el.getAttribute("data-wexm-layer") || (el.id ? "#" + el.id : selectorOf(el)), 80);
	listen(doc, "shown.bs.modal", (e) => modal(keyOf(e.target), "open"));
	listen(doc, "hidden.bs.modal", (e) => {
		const el = e.target;
		modal(keyOf(el), "close");
		forms.forEach((F) => { if (F.root && el.contains(F.root)) closeForm(F, "modal", false); });   // закрыли модалку с недозаполненной формой
	});
}

// ───────────────────────── слежение за state / storage (корзина и т.п.) ─────────────────────────
// watch(name, getter, { view, every, on, onChange, silent })
//   getter(state) возвращает то, что нужно видеть в аналитике (ТОЛЬКО то, что не персональные данные!).
//   Триггеры: view → $change вью (работает и для shareState, и для state.storage), on(cb) → ваша подписка,
//   иначе опрос раз в `every` мс (по умолчанию 1500), пока вкладка видима.
function plain(v, d) {
	d = d || 0;
	if (v == null || typeof v === "number" || typeof v === "boolean") return v;
	if (typeof v === "string") return clip(v, 80);
	if (typeof v === "function" || d > 3) return undefined;
	if (Array.isArray(v)) return v.slice(0, 20).map((x) => plain(x, d + 1));
	const o = {};
	Object.keys(v).slice(0, 20).forEach((k) => { const x = plain(v[k], d + 1); if (x !== undefined) o[clip(k, 40)] = x; });
	return o;
}
function watch(name, getter, opts) {
	if (!started) { pre.push(["watch", [name, getter, opts]]); return noop; }
	const o = opts || {};
	const w = { st: undefined, last: undefined, t: 0, timer: null };
	const offs = [];
	const run = () => {
		let v;
		try { v = plain(getter(w.st)); } catch (e) { return; }
		const s = JSON.stringify(v === undefined ? null : v);
		if (s === w.last) return;
		const prev = w.last === undefined ? undefined : JSON.parse(w.last);
		w.last = s;
		tsOverride = w.t || 0;   // событие датируем моментом изменения, а не отправки (иначе нарушится порядок для воронок)
		try {
			if (!o.silent) { if (!page) startPage("soft"); emit("state", { name: clip(name, 60), val: v }); }
			if (o.onChange) { try { o.onChange(v, prev); } catch (e) { /* ignore */ } }
		} finally { tsOverride = 0; w.t = 0; }
	};
	const soon = (st) => { if (st !== undefined) w.st = st; if (!w.t) w.t = now(); clearTimeout(w.timer); w.timer = setTimeout(run, o.debounce == null ? 60 : o.debounce); };
	if (o.view && o.view.on) {
		const h1 = (st) => soon(st), h2 = (st) => soon(st);
		o.view.on("$mount", h1); o.view.on("$change", h2);
		offs.push(() => { if (o.view.off) { o.view.off("$mount", h1); o.view.off("$change", h2); } });
		if (o.view.state && typeof o.view.state !== "function") w.st = o.view.state;
		if (o.state) w.st = o.state();
		if (w.st !== undefined) soon();
	}
	if (o.on) { const off = o.on(() => soon()); if (typeof off === "function") offs.push(off); }
	if (!o.view && !o.on) {
		const iv = setInterval(() => { if (visible) run(); }, o.every || 1500);
		offs.push(() => clearInterval(iv));
		run();
	}
	const stop = () => { clearTimeout(w.timer); offs.forEach((f) => f()); };
	cleanups.push(stop);
	return stop;
}
// ключ Wex storage: state.storage.cart → localStorage["JQVM_ls_cart"]; подходит и для своего ключа (raw:true)
function watchStorage(key, name, opts) {
	const o = opts || {};
	const k = o.raw ? key : "JQVM_ls_" + key;
	const read = () => { try { return JSON.parse(win.localStorage.getItem(k)); } catch (e) { return null; } };
	const getter = o.pick ? () => o.pick(read()) : read;
	return watch(name || key, getter, Object.assign({}, o, { on: (cb) => { win.addEventListener("storage", cb); return () => win.removeEventListener("storage", cb); }, every: undefined, view: undefined }));
}
// cart(getter, opts): getter(state) → массив позиций или { items, total }. Шлёт state-снимок 'cart' + cart_add / cart_remove
function cart(getter, opts) {
	const o = Object.assign({ id: "id", qty: "qty", price: "price" }, opts);
	const norm = (raw) => {
		const arr = Array.isArray(raw) ? raw : raw && Array.isArray(raw.items) ? raw.items : [];
		const items = arr.map((it) => ({ id: clip(it[o.id] != null ? it[o.id] : it.sku != null ? it.sku : it.name, 40), qty: +it[o.qty] || 1, price: +it[o.price] || 0 }));
		let value = raw && !Array.isArray(raw) && raw.total != null ? +raw.total : items.reduce((a, i) => a + i.qty * i.price, 0);
		return { n: items.length, qty: items.reduce((a, i) => a + i.qty, 0), value: Math.round(value * 100) / 100, cur: o.currency, items: items.slice(0, 20) };
	};
	let prev = null;
	const diff = (v) => {
		if (prev) {
			const was = {}; prev.items.forEach((i) => { was[i.id] = i; });
			const now_ = {}; v.items.forEach((i) => { now_[i.id] = i; });
			v.items.forEach((i) => { const d = i.qty - (was[i.id] ? was[i.id].qty : 0); if (d > 0) track("cart_add", { id: i.id, qty: d, price: i.price, value: d * i.price }); else if (d < 0) track("cart_remove", { id: i.id, qty: -d, price: i.price }); });
			prev.items.forEach((i) => { if (!now_[i.id]) track("cart_remove", { id: i.id, qty: i.qty, price: i.price }); });
		}
		prev = v;
	};
	return watch("cart", (st) => norm(getter(st)), Object.assign({}, opts, { onChange: (v) => diff(v) }));
}
function bindStep(name, getter, opts) {
	const o = opts || {};
	return watch(name + ".step", getter, Object.assign({}, o, {
		silent: true,
		onChange: (v) => { if (v == null) return; formStep(name, v, { total: o.total || (o.names && o.names.length), name: o.names ? o.names[Number(v) - 1] : undefined }); },
	}));
}

// ───────────────────────── жизненный цикл ─────────────────────────
function lifecycleHooks() {
	listen(doc, "visibilitychange", () => {
		tick();
		visible = doc.visibilityState === "visible";
		if (!visible && page && !page.ignored) {
			emit("ping", snapshot());           // накопительный снимок (на мобильных pagehide не гарантирован)
			leaveForms("hidden", true);         // снимок незавершённых форм
			flush(true);
		}
		if (visible) { lastActivity = now(); if (page) page.lastTick = now(); resendStashed(); }
	});
	listen(win, "pagehide", () => {
		unloading = true;
		endPage("unload");
		flush(true);
		unloading = false;
	});
	listen(win, "pageshow", (e) => {
		if (e.persisted && started && !page) { visible = true; startPage("restore"); }
	});
	listen(win, "online", resendStashed);
	["keydown", "pointerdown", "touchstart", "wheel"].forEach((ev) => listen(doc, ev, () => { lastActivity = now(); }, { passive: true, capture: true }));
	const iv = setInterval(() => {
		tick();
		if (!page || page.ignored || !visible || now() - lastActivity > 1500) return;
		const s = jparse(store.get("wexm:s"), null) || session;
		if (s && now() - s.last > cfg.sessionTimeout) {   // вернулись после долгого простоя: новая сессия, новая «страница»
			endPage("session"); flush(); session = null; startPage("resume");
		} else touchSession();
	}, 1000);
	cleanups.push(() => clearInterval(iv));
}

function start() {
	if (started) return;
	started = true;
	pendingFresh = touchSession(true);
	hookHistory();
	lifecycleHooks();
	listen(doc, "click", onClick, { capture: true, passive: true }); // data-track работает всегда, остальное — по флагам
	initCursor();
	if (cfg.scroll) initScroll();
	if (cfg.errors) initErrors();
	if (cfg.vitals) initVitals();
	if (cfg.forms) initForms();
	if (cfg.modals) initModals();
	visible = doc.visibilityState !== "hidden";
	resendStashed();
	if (cfg.autoPageview) startPage("hard");
	pre.splice(0).forEach(([fn, args]) => api[fn].apply(null, args));
	log("started", { site: cfg.site, session: session.id, sampled, dnt: dntOn() });
}

function init(options) {
	if (!win) return api;
	if (cfg && started) return api;
	if (win.name === "wexm-viewer") return api;   // страница открыта во вьюере (iframe): не собираем, чтобы не портить статистику
	const o = options || {};
	cfg = merge(DEFAULTS, o);
	cfg.endpoint = normalizeEndpoint(cfg.endpoint);
	if (o.cursor === false) cfg.cursor = false;
	if (o.cursor === true) cfg.cursor = DEFAULTS.cursor;
	store = makeStore(cfg.storage);
	persist = makeStore("local");
	try { optedOut = win.localStorage.getItem("wexm:out") === "1"; } catch (e) { optedOut = false; }
	try { consented = win.localStorage.getItem("wexm:consent") === "1"; } catch (e) { consented = false; }
	loadVisitor();
	const go = () => start();
	if (doc.readyState === "loading") doc.addEventListener("DOMContentLoaded", go, { once: true }); else go();
	return api;
}

function destroy() {
	if (page) { try { endPage("destroy"); flush(true); } catch (e) { /* ignore */ } }
	cleanups.splice(0).forEach((f) => { try { f(); } catch (e) { /* ignore */ } });
	drains.length = 0;
	started = false;
	cfg = null;
	page = firstPage = session = null;
	queue = [];
}

function optOut() {
	optedOut = true;
	try { win.localStorage.setItem("wexm:out", "1"); win.localStorage.removeItem("wexm:q"); } catch (e) { /* ignore */ }
	queue = [];
}
function optIn() {
	optedOut = false;
	consented = true;
	try { win.localStorage.removeItem("wexm:out"); win.localStorage.setItem("wexm:consent", "1"); } catch (e) { /* ignore */ }
	// страница, открытая до согласия, не была засчитана — засчитываем сейчас
	if (started && cfg.autoPageview && (!page || (!page.pv && !page.ignored))) { const k = page && page.kind; page = null; startPage(k || "hard"); }
}

// ───────────────────────── интеграция с Wex ─────────────────────────
// view.plugin(WexMonitoring.plugin({ endpoint: '/api/collect' }))
//   • инициализирует мониторинг (если ещё не), • view.track(name, props), • $route от wex-router → pageview
function plugin(options) {
	return function () {
		const { view } = this;
		if (!cfg) init(options);
		const ctx = this;
		view.track = track;
		view.watch = (name, getter, o) => watch(name, getter, Object.assign({ view, state: () => ctx.state }, o));
		view.cart = (getter, o) => cart(getter, Object.assign({ view, state: () => ctx.state }, o));
		view.bindStep = (name, getter, o) => bindStep(name, getter, Object.assign({ view, state: () => ctx.state }, o));
		return {
			$route: () => onNav("push"),
			$destroy: noop,
		};
	};
}
// Директива w-track: <button w-track="'signup', { plan: plan.id }">  → событие по клику с вычисленными props
function registerWex() {
	const W = win && (win.Wex || win.jqvm);
	if (!W || !W.directive || registerWex.done) return;
	registerWex.done = true;
	W.directive("w-track", {
		mounted($el, attrs) {
			const el = $el[0];
			const scope = this.scope;
			const exp = attrs["w-track"];
			const fn = () => {
				let args;
				try { args = scope.parse("[" + exp + "]"); } catch (e) { args = [exp]; }
				track(args && args[0], args && args[1]);
			};
			el.__wexm = fn;
			el.addEventListener("click", fn);
		},
		unmounted($el) {
			const el = $el[0];
			if (el && el.__wexm) { el.removeEventListener("click", el.__wexm); delete el.__wexm; }
		},
	});
}

const api = { init, pageview, track, identify, captureError, watch, formStep, formDone, formFail, modal };   // для повторного вызова отложенных (до init) команд
registerWex();

// Автостарт по атрибутам <script data-endpoint="..." data-site="...">
try {
	const s = doc && doc.currentScript;
	if (s && (s.hasAttribute("data-endpoint") || s.hasAttribute("data-site"))) {
		const d = s.dataset, bool = (v, def) => (v == null ? def : v !== "false"), o = {};
		if (d.endpoint) o.endpoint = d.endpoint;
		if (d.site) o.site = d.site;
		if (d.storage) o.storage = d.storage;
		if (d.domains) o.domains = d.domains.split(",").map((x) => x.trim());
		if (d.sample) o.sample = parseFloat(d.sample);
		["spa", "hash", "keepQuery", "clicks", "outbound", "downloads", "rage", "dead", "scroll", "errors", "vitals", "consent", "debug", "autoPageview", "forms", "modals"].forEach((k) => {
			if (d[k] != null) o[k] = bool(d[k]);
		});
		if (d.dnt != null) o.respectDNT = bool(d.dnt);
		if (d.cursor === "false") o.cursor = false;
		else if (d.cursor === "clicks") o.cursor = { move: false };
		init(o);
	}
} catch (e) { /* ignore */ }

// Публичный API. rolldown собирает UMD: глобал window.WexMonitoring = { init, track, ... }
const flushNow = () => flush();
const isActive = () => active();
const config = () => cfg;
export {
	VERSION as version, init, pageview, track, identify, captureError, flushNow as flush, optIn, optOut, isActive, destroy, plugin, config,
	watch, watchStorage, cart, bindStep, formStep, formDone, formFail, modal,
};