(function(global, factory) {
  typeof exports === 'object' && typeof module !== 'undefined' ?  factory(exports) :
  typeof define === 'function' && define.amd ? define(['exports'], factory) :
  (global = typeof globalThis !== 'undefined' ? globalThis : global || self, factory((global.WexMonitoringViewer = {})));
})(this, function(exports) {
Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' });
// src/plugins/monitoring/wex-monitoring-viewer.js
/*!
	* Wex Monitoring Viewer: просмотр данных wex-monitoring-tracker.js прямо в браузере, без сервера аналитики.
	* Heatmap поверх настоящей страницы (клики, путь курсора, rage/dead, глубина скролла, нагрузка по элементам),
	* аналитика форм и степперов (где бросают, какие поля пропущены), воронки, проблемы (ошибки, vitals), корзина.
	*
	*   <div id="v"></div>
	*   WexMonitoringViewer.mount('#v', { source: '/api/events' })           // JSON-массив или NDJSON
	*   WexMonitoringViewer.mount('#v', { events: [...], pageUrl: p => 'https://my-site.com' + p })
	*
	* Опции: source, events, pageUrl(path), goals (имена событий-целей), refresh (мс, автообновление), title.
	* Данные можно также загрузить файлом (NDJSON/JSON) кнопкой «Файл».
	* Аналитика — чистые функции: WexMonitoringViewer.analyze.{overview, forms, funnel, issues, heat, elements, scrollReach}.
	* Зависимостей нет. Страница в iframe грузится с name="wexm-viewer": трекер в нём отключается и не портит статистику.
	*/
	const global = typeof window !== "undefined" ? window : globalThis;
	const VERSION = "0.1.0";
	const DEFAULT_GOALS = [
		"purchase",
		"order",
		"checkout_done",
		"signup",
		"subscribe"
	];
	const esc = (s) => String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({
		"&": "&amp;",
		"<": "&lt;",
		">": "&gt;",
		"\"": "&quot;",
		"'": "&#39;"
	})[c]);
	const sum = (a) => a.reduce((x, y) => x + y, 0);
	const avg = (a) => a.length ? sum(a) / a.length : 0;
	const quantile = (arr, q) => {
		if (!arr.length) return 0;
		const a = arr.slice().sort((x, y) => x - y);
		const i = (a.length - 1) * q, lo = Math.floor(i), hi = Math.ceil(i);
		return a[lo] + (a[hi] - a[lo]) * (i - lo);
	};
	const median = (a) => quantile(a, .5);
	const pct = (a, b) => b ? Math.round(a / b * 1e3) / 10 : 0;
	const fmtN = (n) => n == null ? "—" : Math.abs(n) >= 1e6 ? (n / 1e6).toFixed(1) + "M" : Math.abs(n) >= 1e4 ? Math.round(n / 1e3) + "k" : String(Math.round(n * 10) / 10);
	const fmtDur = (ms) => {
		if (!ms || ms < 0) return "0с";
		if (ms < 1e3) return Math.round(ms) + "мс";
		const s = Math.round(ms / 1e3);
		return s < 60 ? s + "с" : s < 3600 ? Math.floor(s / 60) + "м " + s % 60 + "с" : Math.floor(s / 3600) + "ч " + Math.floor(s % 3600 / 60) + "м";
	};
	const groupBy = (arr, fn) => {
		const m = /* @__PURE__ */ new Map();
		arr.forEach((x) => {
			const k = fn(x);
			if (k == null) return;
			if (!m.has(k)) m.set(k, []);
			m.get(k).push(x);
		});
		return m;
	};
	const bump = (o, k, n) => {
		o[k] = (o[k] || 0) + (n == null ? 1 : n);
	};
	const top = (o, n) => Object.keys(o).map((k) => ({
		name: k,
		n: o[k]
	})).sort((a, b) => b.n - a.n).slice(0, n || 10);
	const shortSel = (s) => {
		s = String(s || "");
		return s.length > 60 ? "…" + s.slice(-58) : s;
	};
	const devOf = (e) => {
		const w = e.env && e.env.vw || e.w || 0;
		return w >= 1024 ? "desktop" : w >= 600 ? "tablet" : w ? "mobile" : "desktop";
	};
	const DEV_NAME = {
		desktop: "Десктоп",
		tablet: "Планшет",
		mobile: "Мобильный"
	};
	const DEV_W = {
		desktop: 1280,
		tablet: 768,
		mobile: 390
	};
	function prepare(raw) {
		const ev = [];
		(raw || []).forEach((e) => {
			if (e && typeof e === "object" && e.type && e.ts) {
				e.dev = devOf(e);
				ev.push(e);
			}
		});
		ev.sort((a, b) => a.ts - b.ts);
		return ev;
	}
	function parseText(text) {
		text = String(text || "").trim();
		if (!text) return [];
		if (text[0] === "[") return JSON.parse(text);
		return text.split("\n").map((l) => {
			try {
				return JSON.parse(l);
			} catch (e) {
				return null;
			}
		}).filter(Boolean);
	}
	function filterEvents(ev, f) {
		f = f || {};
		return ev.filter((e) => (!f.from || e.ts >= f.from) && (!f.dev || f.dev === "all" || e.dev === f.dev));
	}
	function pagesIndex(ev) {
		const m = /* @__PURE__ */ new Map();
		ev.forEach((e) => {
			if (!e.pid) return;
			let p = m.get(e.pid);
			if (e.type === "pageview") {
				p = p || {
					pid: e.pid,
					dur: 0,
					eng: 0,
					scroll: 0
				};
				Object.assign(p, {
					sid: e.sid,
					vid: e.vid,
					path: e.path,
					ts: e.ts,
					dev: e.dev,
					title: e.title,
					ref: e.ref,
					utm: e.utm,
					nav: e.nav
				});
				m.set(e.pid, p);
			} else if ((e.type === "ping" || e.type === "leave") && p) {
				p.dur = Math.max(p.dur, e.dur || 0);
				p.eng = Math.max(p.eng, e.eng || 0);
				p.scroll = Math.max(p.scroll, e.scroll || 0);
			}
		});
		return m;
	}
	const hostOf = (u) => {
		try {
			return new URL(u).hostname.replace(/^www\./, "");
		} catch (e) {
			return u || "";
		}
	};
	function overview(ev, goals) {
		goals = goals || DEFAULT_GOALS;
		const pages = Array.from(pagesIndex(ev).values());
		const bySid = groupBy(ev, (e) => e.sid);
		const sessions = bySid.size;
		const out = {
			sessions,
			visitors: new Set(ev.map((e) => e.vid)).size,
			pageviews: pages.length,
			avgEng: avg(pages.map((p) => p.eng)),
			avgDur: avg(pages.map((p) => p.dur))
		};
		let bounced = 0;
		const src = {}, dev = {}, goalS = {};
		const first = {};
		bySid.forEach((evs, sid) => {
			const pv = evs.filter((e) => e.type === "pageview");
			const inter = evs.some((e) => /^(click|event|form|state)$/.test(e.type));
			const eng = sum(pages.filter((p) => p.sid === sid).map((p) => p.eng));
			if (pv.length <= 1 && !inter && eng < 1e4) bounced++;
			const f = pv[0];
			if (f) {
				bump(src, f.utm && f.utm.source ? "utm: " + f.utm.source : f.ref ? hostOf(f.ref) : "прямой заход");
				first[f.path] = (first[f.path] || 0) + 1;
			}
			bump(dev, evs[0].dev);
			const names = /* @__PURE__ */ new Set();
			evs.forEach((e) => {
				if (e.type === "event" && goals.indexOf(e.name) !== -1) names.add(e.name);
				if (e.type === "form" && e.stage === "done") names.add("форма: " + e.form);
			});
			names.forEach((n) => bump(goalS, n));
		});
		out.bounce = pct(bounced, sessions);
		out.sources = top(src, 8);
		out.devices = dev;
		out.goals = Object.keys(goalS).map((k) => ({
			name: k,
			sessions: goalS[k],
			rate: pct(goalS[k], sessions)
		})).sort((a, b) => b.sessions - a.sessions);
		out.entry = first;
		const byPath = groupBy(pages, (p) => p.path);
		out.pages = Array.from(byPath.entries()).map(([path, ps]) => ({
			path,
			views: ps.length,
			sessions: new Set(ps.map((p) => p.sid)).size,
			avgEng: avg(ps.map((p) => p.eng)),
			avgScroll: avg(ps.map((p) => p.scroll)),
			entry: first[path] || 0
		})).sort((a, b) => b.views - a.views);
		const day = (t) => {
			const d = new Date(t);
			return d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0") + "-" + String(d.getDate()).padStart(2, "0");
		};
		const perDay = {};
		bySid.forEach((evs) => bump(perDay, day(evs[0].ts)));
		out.daily = Object.keys(perDay).sort().slice(-14).map((d) => ({
			day: d,
			n: perDay[d]
		}));
		out.cart = cartStats(ev, bySid, goals);
		return out;
	}
	function cartStats(ev, bySid, goals) {
		const snaps = ev.filter((e) => e.type === "state" && e.name === "cart");
		const adds = ev.filter((e) => e.type === "event" && e.name === "cart_add");
		if (!snaps.length && !adds.length) return null;
		let withCart = 0, abandoned = 0, abandonedValue = 0, ordered = 0;
		const items = {};
		bySid.forEach((evs) => {
			const cs = evs.filter((e) => e.type === "state" && e.name === "cart");
			const hadAdd = evs.some((e) => e.type === "event" && e.name === "cart_add");
			const last = cs.length ? cs[cs.length - 1].val : null;
			if (!(hadAdd || cs.some((c) => c.val && c.val.n > 0))) return;
			withCart++;
			if (evs.some((e) => e.type === "event" && goals.indexOf(e.name) !== -1 || e.type === "form" && e.stage === "done")) ordered++;
			else if (last && last.n > 0) {
				abandoned++;
				abandonedValue += last.value || 0;
				(last.items || []).forEach((i) => bump(items, i.id, i.qty || 1));
			}
		});
		return {
			sessions: withCart,
			ordered,
			abandoned,
			abandonRate: pct(abandoned, withCart),
			abandonedValue,
			avgAbandoned: abandoned ? abandonedValue / abandoned : 0,
			topItems: top(items, 6),
			adds: adds.length,
			removes: ev.filter((e) => e.type === "event" && e.name === "cart_remove").length
		};
	}
	function forms(ev) {
		const fe = ev.filter((e) => e.type === "form");
		const doneMode = new Set(fe.filter((e) => e.stage === "done").map((e) => e.form));
		const result = [];
		groupBy(fe, (e) => e.form).forEach((list, name) => {
			const insts = [];
			groupBy(list, (e) => e.fid).forEach((evs) => insts.push(buildInstance(evs, doneMode.has(name))));
			result.push(summarizeForm(name, insts, doneMode.has(name)));
		});
		return result.sort((a, b) => b.starts - a.starts);
	}
	function buildInstance(evs, hasDone) {
		evs.sort((a, b) => a.ts - b.ts);
		const I = {
			sid: evs[0].sid,
			reached: /* @__PURE__ */ new Set(),
			started: false,
			submitted: false,
			done: false,
			failed: 0,
			lastStep: null,
			lastField: null,
			snaps: /* @__PURE__ */ new Map(),
			dur: 0,
			total: 0,
			names: {}
		};
		evs.forEach((e) => {
			if (e.steps) I.total = Math.max(I.total, e.steps);
			if (e.step != null) {
				I.reached.add(e.step);
				if (e.stepName) I.names[e.step] = e.stepName;
				if (I.lastStep == null) I.lastStep = e.step;
			}
			if (e.stage !== "view") I.started = true;
			if (e.stage === "step") {
				I.reached.add(e.to);
				I.lastStep = e.to;
				I.snaps.set(e.step, e.fields || []);
			} else if (e.stage === "submit") {
				I.submitted = true;
				I.snaps.set(e.step != null ? e.step : 0, e.fields || []);
			} else if (e.stage === "leave") {
				I.snaps.set(e.step != null ? e.step : 0, e.fields || []);
				I.lastStep = e.step != null ? e.step : I.lastStep;
			} else if (e.stage === "done") I.done = true;
			else if (e.stage === "fail") I.failed++;
			if (e.last) I.lastField = e.last;
			if (e.step != null && e.stage !== "step" && e.stage !== "view") I.lastStep = e.step;
			I.dur = Math.max(I.dur, e.dur || 0);
		});
		I.success = I.done || !hasDone && I.submitted;
		I.abandoned = I.started && !I.success;
		return I;
	}
	function summarizeForm(name, insts, doneMode) {
		const steps = /* @__PURE__ */ new Set();
		let total = 0;
		insts.forEach((I) => {
			I.reached.forEach((s) => steps.add(s));
			total = Math.max(total, I.total);
			I.snaps.forEach((_, s) => steps.add(s));
		});
		const stepList = Array.from(steps).sort((a, b) => typeof a === "number" && typeof b === "number" ? a - b : String(a).localeCompare(String(b)));
		const numeric = stepList.every((s) => typeof s === "number");
		const S = {
			name,
			doneMode,
			views: insts.length,
			starts: insts.filter((i) => i.started).length,
			done: insts.filter((i) => i.success).length,
			abandoned: insts.filter((i) => i.abandoned).length,
			errors: sum(insts.map((i) => sum(Array.from(i.snaps.values()).map((f) => sum(f.map((x) => x.inv)))))),
			failed: sum(insts.map((i) => i.failed)),
			avgDur: avg(insts.filter((i) => i.success).map((i) => i.dur)),
			steps: [],
			total: Math.max(total, stepList.length)
		};
		S.abandonRate = pct(S.abandoned, S.starts);
		S.convRate = pct(S.done, S.starts);
		stepList.forEach((st, idx) => {
			const reached = insts.filter((i) => i.reached.has(st) || i.snaps.has(st));
			const next = numeric ? stepList[idx + 1] : void 0;
			const passed = reached.filter((i) => i.success || next !== void 0 && i.reached.has(next) || numeric && Math.max.apply(null, Array.from(i.reached)) > st);
			const leftHere = reached.filter((i) => i.abandoned && i.lastStep === st);
			const row = {
				n: st,
				name: null,
				reached: reached.length,
				passed: passed.length,
				dropped: reached.length - passed.length,
				fields: []
			};
			insts.forEach((i) => {
				if (i.names[st] && !row.name) row.name = i.names[st];
			});
			const F = {};
			reached.forEach((i) => {
				const snap = i.snaps.get(st);
				if (!snap) return;
				const isPassed = passed.indexOf(i) !== -1, isLeft = leftHere.indexOf(i) !== -1;
				snap.forEach((f) => {
					const o = F[f.k] = F[f.k] || {
						k: f.k,
						l: f.l,
						t: f.t,
						rq: 0,
						seen: 0,
						touched: 0,
						filled: 0,
						blankPassed: 0,
						blankLeft: 0,
						ms: [],
						chg: 0,
						inv: 0,
						invInst: 0,
						lastHere: 0,
						leftN: 0,
						passN: 0
					};
					o.seen++;
					o.rq = o.rq || f.rq;
					if (!o.l && f.l) o.l = f.l;
					if (f.foc > 0) {
						o.touched++;
						o.ms.push(f.ms);
					}
					if (f.fl) o.filled++;
					o.chg += f.chg;
					o.inv += f.inv;
					if (f.inv > 0) o.invInst++;
					if (isPassed) {
						o.passN++;
						if (!f.fl) o.blankPassed++;
					}
					if (isLeft) {
						o.leftN++;
						if (!f.fl) o.blankLeft++;
						if (i.lastField === f.k) o.lastHere++;
					}
				});
			});
			row.fields = Object.keys(F).map((k) => {
				const o = F[k];
				return {
					k: o.k,
					l: o.l,
					t: o.t,
					rq: o.rq,
					seen: o.seen,
					touchedRate: pct(o.touched, o.seen),
					filledRate: pct(o.filled, o.seen),
					blankPassed: o.blankPassed,
					blankPassedRate: pct(o.blankPassed, o.passN),
					blankLeft: o.blankLeft,
					blankLeftRate: pct(o.blankLeft, o.leftN),
					avgMs: avg(o.ms),
					avgChg: o.seen ? o.chg / o.seen : 0,
					inv: o.inv,
					invRate: pct(o.invInst, o.seen),
					lastHere: o.lastHere
				};
			}).sort((a, b) => b.lastHere - a.lastHere || b.blankLeftRate - a.blankLeftRate || b.inv - a.inv);
			S.steps.push(row);
		});
		let worst = null;
		S.steps.forEach((s) => s.fields.forEach((f) => {
			if (f.lastHere && (!worst || f.lastHere > worst.n)) worst = {
				step: s.n,
				stepName: s.name,
				field: f.k,
				label: f.l,
				n: f.lastHere
			};
		}));
		S.worstField = worst;
		S.worstStep = S.steps.slice().sort((a, b) => b.dropped - a.dropped)[0] || null;
		return S;
	}
	const globRe = (v) => new RegExp("^" + String(v).split("*").map((x) => x.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*"), "");
	function matchPath(p, v) {
		p = p || "";
		if (String(v).indexOf("re:") === 0) try {
			return new RegExp(v.slice(3)).test(p);
		} catch (e) {
			return false;
		}
		return globRe(v).test(p);
	}
	function matchStep(e, st, ctx) {
		const v = String(st.value == null ? "" : st.value);
		switch (st.type) {
			case "page": return e.type === "pageview" && matchPath(e.path, v);
			case "event": return e.type === "event" && globRe(v).test(e.name || "") && (e.name === v || true);
			case "click": return e.type === "click" && ((e.sel || "").indexOf(v) !== -1 || (e.text || "").toLowerCase().indexOf(v.toLowerCase()) !== -1);
			case "modal": return e.type === "modal" && e.action === "open" && (e.key || "").indexOf(v) !== -1;
			case "form": {
				const i = v.lastIndexOf(":");
				const name = v.slice(0, i), what = v.slice(i + 1);
				if (e.type !== "form" || e.form !== name) return false;
				if (what === "done") return e.stage === "done" || e.stage === "submit" && !(ctx && ctx.doneMode.has(name));
				if (what === "start") return e.stage !== "view";
				if (what === "view") return true;
				const n = Number(what), s = isNaN(n) ? what : n;
				return e.step === s && e.stage !== "step" || e.stage === "step" && e.to === s || e.stage === "step" && e.step === s;
			}
		}
		return false;
	}
	function funnel(ev, steps) {
		const ctx = { doneMode: new Set(ev.filter((e) => e.type === "form" && e.stage === "done").map((e) => e.form)) };
		const counts = steps.map(() => 0), gaps = steps.map(() => []);
		groupBy(ev, (e) => e.sid).forEach((evs) => {
			let idx = 0, last = 0;
			for (let i = 0; i < evs.length && idx < steps.length; i++) if (matchStep(evs[i], steps[idx], ctx)) {
				counts[idx]++;
				if (idx > 0) gaps[idx].push(evs[i].ts - last);
				last = evs[i].ts;
				idx++;
			}
		});
		const rows = steps.map((s, i) => ({
			label: s.label || s.value,
			count: counts[i],
			fromFirst: pct(counts[i], counts[0]),
			fromPrev: i ? pct(counts[i], counts[i - 1]) : 100,
			drop: i ? counts[i - 1] - counts[i] : 0,
			medianGap: median(gaps[i])
		}));
		let worst = -1;
		rows.forEach((r, i) => {
			if (i && (worst < 0 || r.drop > rows[worst].drop)) worst = i;
		});
		return {
			rows,
			worst
		};
	}
	function autoFunnels(ev) {
		const list = [];
		const fs = forms(ev).filter((f) => f.steps.length > 1 || f.done);
		const adds = ev.some((e) => e.type === "event" && e.name === "cart_add");
		const cartModal = ev.find((e) => e.type === "modal" && /cart|basket|корзин/i.test(e.key || ""));
		const goal = DEFAULT_GOALS.filter((g) => ev.some((e) => e.type === "event" && e.name === g))[0];
		fs.forEach((f) => {
			const st = f.steps.map((s) => ({
				label: "Шаг " + s.n + (s.name ? ": " + s.name : ""),
				type: "form",
				value: f.name + ":" + s.n
			}));
			if (f.done) st.push({
				label: "Оформлено",
				type: "form",
				value: f.name + ":done"
			});
			if (st.length > 1) list.push({
				id: "auto-form-" + f.name,
				name: "Форма «" + f.name + "»: шаги",
				steps: st,
				auto: true
			});
		});
		if (adds) {
			const f = fs[0];
			const st = [{
				label: "Добавили в корзину",
				type: "event",
				value: "cart_add"
			}];
			if (cartModal) st.push({
				label: "Открыли корзину",
				type: "modal",
				value: cartModal.key
			});
			if (f) {
				st.push({
					label: "Начали оформление",
					type: "form",
					value: f.name + ":start"
				});
				if (f.steps.length > 2) st.push({
					label: "Дошли до «" + (f.steps[f.steps.length - 1].name || "последнего шага") + "»",
					type: "form",
					value: f.name + ":" + f.steps[f.steps.length - 1].n
				});
				st.push({
					label: "Оплатили",
					type: f.done || !goal ? "form" : "event",
					value: f.done || !goal ? f.name + ":done" : goal
				});
			} else if (goal) st.push({
				label: "Покупка",
				type: "event",
				value: goal
			});
			if (st.length > 1) list.push({
				id: "auto-commerce",
				name: "Корзина → покупка",
				steps: st,
				auto: true
			});
		}
		return list;
	}
	function issues(ev) {
		const sel = (type) => {
			const m = {};
			ev.filter((e) => e.type === type).forEach((e) => {
				const o = m[e.sel] = m[e.sel] || {
					sel: e.sel,
					tag: e.tag,
					n: 0,
					sessions: /* @__PURE__ */ new Set(),
					paths: {}
				};
				o.n++;
				o.sessions.add(e.sid);
				bump(o.paths, e.path);
			});
			return Object.keys(m).map((k) => ({
				sel: k,
				tag: m[k].tag,
				n: m[k].n,
				sessions: m[k].sessions.size,
				paths: top(m[k].paths, 3).map((p) => p.name)
			})).sort((a, b) => b.n - a.n);
		};
		const errs = {};
		ev.filter((e) => e.type === "error").forEach((e) => {
			const k = [
				e.kind,
				e.message,
				e.src,
				e.line
			].join("|");
			const o = errs[k] = errs[k] || {
				kind: e.kind,
				message: e.message,
				src: e.src,
				line: e.line,
				stack: e.stack,
				n: 0,
				sessions: /* @__PURE__ */ new Set(),
				last: 0,
				paths: {}
			};
			o.n++;
			o.sessions.add(e.sid);
			o.last = Math.max(o.last, e.ts);
			bump(o.paths, e.path);
		});
		const vit = {};
		ev.filter((e) => e.type === "vitals").forEach((e) => {
			(vit[e.path] = vit[e.path] || []).push(e);
		});
		const vitals = Object.keys(vit).map((p) => {
			const l = vit[p], q = (k) => {
				const a = l.map((x) => x[k]).filter((x) => x != null);
				return a.length ? quantile(a, .75) : null;
			};
			return {
				path: p,
				n: l.length,
				lcp: q("lcp"),
				cls: q("cls"),
				inp: q("inp"),
				ttfb: q("ttfb"),
				fcp: q("fcp")
			};
		}).sort((a, b) => b.n - a.n);
		return {
			rage: sel("rage"),
			dead: sel("dead"),
			errors: Object.keys(errs).map((k) => Object.assign({}, errs[k], {
				sessions: errs[k].sessions.size,
				paths: top(errs[k].paths, 3).map((p) => p.name)
			})).sort((a, b) => b.n - a.n),
			vitals
		};
	}
	const inPage = (e, path, dev) => e.path === path && (!dev || dev === "all" || e.dev === dev);
	function layersFor(ev, path, dev) {
		const m = {};
		ev.forEach((e) => {
			if (e.type === "click" && inPage(e, path, dev) && e.lay) bump(m, e.lay + (e.fx ? "" : "|abs"));
		});
		return top(m, 12).map((x) => x.name.replace("|abs", ""));
	}
	function heat(ev, o) {
		const { path, dev, mode, layer, W } = o;
		const pts = [];
		const ws = [];
		const hs = [];
		const L = layer && layer !== "page" ? layer : null;
		ev.forEach((e) => {
			if (!inPage(e, path, dev)) return;
			if (mode === "click" || mode === "rage" || mode === "dead") {
				if (mode === "click" && e.type !== "click" || mode !== "click" && e.type !== mode) return;
				if (!!L !== !!e.lay || L && e.lay !== L) {
					if (!(mode !== "click" && !L)) return;
				}
				const dw = e.dw || e.w || W, k = W / dw;
				if (L) {
					if (e.vx == null) return;
					pts.push([
						e.vx * (W / (e.w || W)),
						e.vy,
						1
					]);
				} else pts.push([
					e.x * k,
					e.y,
					1
				]);
				ws.push(e.w || 0);
				hs.push(e.dh || 0);
			} else if (mode === "move" && e.type === "move" && !L) {
				const k = W / (e.dw || e.w || W), p = e.pts || [];
				for (let i = 0; i < p.length; i++) {
					const dt = i + 1 < p.length ? p[i + 1][0] - p[i][0] : 100;
					pts.push([
						p[i][1] * k,
						p[i][2],
						Math.max(.2, Math.min(dt, 600) / 120)
					]);
				}
				ws.push(e.w || 0);
				hs.push(e.dh || 0);
			}
		});
		return {
			pts,
			n: pts.length,
			medW: median(ws.filter(Boolean)),
			medH: median(hs.filter(Boolean))
		};
	}
	function elements(ev, o) {
		const { path, dev, layer } = o;
		const L = layer && layer !== "page" ? layer : null;
		const m = {};
		let total = 0;
		ev.forEach((e) => {
			if (!inPage(e, path, dev)) return;
			if (L ? e.lay !== L : !!e.lay && e.fx) return;
			if (e.type === "click") {
				const r = m[e.sel] = m[e.sel] || {
					sel: e.sel,
					tag: e.tag,
					text: e.text,
					clicks: 0,
					rage: 0,
					dead: 0,
					ix: e.ix,
					sessions: /* @__PURE__ */ new Set()
				};
				r.clicks++;
				r.sessions.add(e.sid);
				if (!r.text && e.text) r.text = e.text;
				total++;
			} else if (e.type === "rage" || e.type === "dead") {
				const r = m[e.sel] = m[e.sel] || {
					sel: e.sel,
					tag: e.tag,
					clicks: 0,
					rage: 0,
					dead: 0,
					sessions: /* @__PURE__ */ new Set()
				};
				r[e.type]++;
			}
		});
		return Object.keys(m).filter((k) => m[k].clicks > 0).map((k) => Object.assign({}, m[k], {
			sessions: m[k].sessions.size,
			share: pct(m[k].clicks, total)
		})).sort((a, b) => b.clicks - a.clicks || b.rage + b.dead - (a.rage + a.dead));
	}
	function scrollReach(ev, o, H) {
		const pages = Array.from(pagesIndex(ev.filter((e) => inPage(e, o.path, o.dev) || e.type !== "pageview" && false)).values()).filter((p) => p.path === o.path && (!o.dev || o.dev === "all" || p.dev === o.dev));
		const n = pages.length;
		if (!n || !H) return {
			views: n,
			curve: [],
			marks: {}
		};
		const bottoms = pages.map((p) => Math.min(100, p.scroll) / 100 * H);
		const curve = [];
		for (let y = 0; y < H; y += 10) curve.push(bottoms.filter((b) => b >= y).length / n);
		const marks = {};
		[
			.75,
			.5,
			.25
		].forEach((t) => {
			const i = curve.findIndex((r) => r < t);
			marks[t] = i < 0 ? H : i * 10;
		});
		return {
			views: n,
			curve,
			marks
		};
	}
	let PAL = null;
	function palette() {
		if (PAL) return PAL;
		const c = global.document.createElement("canvas");
		c.width = 256;
		c.height = 1;
		const g = c.getContext("2d"), gr = g.createLinearGradient(0, 0, 256, 0);
		gr.addColorStop(0, "rgb(30,60,255)");
		gr.addColorStop(.3, "rgb(0,190,255)");
		gr.addColorStop(.5, "rgb(40,220,110)");
		gr.addColorStop(.75, "rgb(255,225,0)");
		gr.addColorStop(1, "rgb(255,35,0)");
		g.fillStyle = gr;
		g.fillRect(0, 0, 256, 1);
		return PAL = g.getImageData(0, 0, 256, 1).data;
	}
	function paintHeat(canvas, pts, radius, opacity, gain) {
		const W = canvas.width, H = canvas.height, ctx = canvas.getContext("2d");
		ctx.clearRect(0, 0, W, H);
		if (!pts.length) return;
		const off = global.document.createElement("canvas");
		off.width = W;
		off.height = H;
		const o = off.getContext("2d");
		const base = Math.min(.5, .16 * gain);
		pts.forEach((p) => {
			const g = o.createRadialGradient(p[0], p[1], 0, p[0], p[1], radius);
			const a = Math.min(1, base * p[2]);
			g.addColorStop(0, "rgba(0,0,0," + a + ")");
			g.addColorStop(1, "rgba(0,0,0,0)");
			o.fillStyle = g;
			o.fillRect(p[0] - radius, p[1] - radius, radius * 2, radius * 2);
		});
		const img = o.getImageData(0, 0, W, H), d = img.data, pal = palette();
		let m = 0;
		for (let i = 3; i < d.length; i += 4) if (d[i] > m) m = d[i];
		const scale = 255 / Math.max(m, 120);
		for (let i = 0; i < d.length; i += 4) {
			const a = d[i + 3];
			if (!a) continue;
			const v = Math.min(255, a * scale), j = Math.floor(v) * 4;
			d[i] = pal[j];
			d[i + 1] = pal[j + 1];
			d[i + 2] = pal[j + 2];
			d[i + 3] = Math.min(255, v * 1.15) * opacity;
		}
		ctx.putImageData(img, 0, 0);
	}
	function paintScroll(canvas, reach, opacity) {
		const ctx = canvas.getContext("2d"), pal = palette();
		ctx.clearRect(0, 0, canvas.width, canvas.height);
		reach.curve.forEach((r, i) => {
			const j = Math.floor(Math.max(0, Math.min(1, r)) * 255) * 4;
			ctx.fillStyle = "rgba(" + pal[j] + "," + pal[j + 1] + "," + pal[j + 2] + "," + .55 * opacity + ")";
			ctx.fillRect(0, i * 10, canvas.width, 10);
		});
		ctx.font = "600 12px system-ui,sans-serif";
		Object.keys(reach.marks).forEach((t) => {
			const y = reach.marks[t];
			ctx.fillStyle = "rgba(0,0,0,.75)";
			ctx.fillRect(0, y - 1, canvas.width, 2);
			const label = Math.round(t * 100) + "% посетителей доходят досюда";
			const w = ctx.measureText(label).width + 16;
			ctx.fillRect(8, y + 4, w, 20);
			ctx.fillStyle = "#fff";
			ctx.fillText(label, 16, y + 18);
		});
	}
	const CSS = `
.wexv{--bg:#f6f7fb;--panel:#fff;--text:#1b1e2b;--muted:#6b7285;--line:#e4e7ef;--accent:#4f46e5;--accent-s:#eef0ff;--good:#16a34a;--warn:#d97706;--bad:#dc2626;--bad-s:#fee2e2;--warn-s:#fef3c7;--good-s:#dcfce7;
font:14px/1.45 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;color:var(--text);background:var(--bg);min-height:100%;padding:16px;box-sizing:border-box}
@media (prefers-color-scheme:dark){.wexv:not([data-theme=light]){--bg:#0f1117;--panel:#181b25;--text:#e8eaf2;--muted:#9097ab;--line:#2a2f3f;--accent:#8b8bff;--accent-s:#23264a;--bad-s:#4a1d1d;--warn-s:#4a3a12;--good-s:#14361f}}
.wexv *{box-sizing:border-box}
.wexv a{color:var(--accent)}
.wexv h2{font-size:15px;margin:0 0 10px}.wexv h3{font-size:13px;margin:16px 0 8px;color:var(--muted);text-transform:uppercase;letter-spacing:.04em}
.wexv-top{display:flex;flex-wrap:wrap;gap:10px;align-items:center;margin-bottom:14px}
.wexv-title{font-size:18px;font-weight:700;margin-right:auto}
.wexv select,.wexv input,.wexv button,.wexv textarea{font:inherit;color:var(--text);background:var(--panel);border:1px solid var(--line);border-radius:8px;padding:6px 10px}
.wexv button{cursor:pointer}.wexv button:hover{border-color:var(--accent)}
.wexv button.pri{background:var(--accent);border-color:var(--accent);color:#fff}
.wexv-tabs{display:flex;gap:4px;flex-wrap:wrap;border-bottom:1px solid var(--line);margin-bottom:16px}
.wexv-tab{border:0!important;background:none!important;border-radius:8px 8px 0 0!important;padding:8px 14px!important;color:var(--muted);border-bottom:2px solid transparent!important}
.wexv-tab.on{color:var(--accent);border-bottom-color:var(--accent)!important;font-weight:600}
.wexv-card{background:var(--panel);border:1px solid var(--line);border-radius:12px;padding:14px 16px;margin-bottom:14px}
.wexv-kpis{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:10px;margin-bottom:14px}
.wexv-kpi{background:var(--panel);border:1px solid var(--line);border-radius:12px;padding:12px 14px}
.wexv-kpi b{display:block;font-size:24px;line-height:1.15}.wexv-kpi span{color:var(--muted);font-size:12px}
.wexv table{width:100%;border-collapse:collapse}.wexv th{font-size:11px;text-transform:uppercase;letter-spacing:.04em;color:var(--muted);text-align:left;font-weight:600;padding:6px 8px;border-bottom:1px solid var(--line)}
.wexv td{padding:7px 8px;border-bottom:1px solid var(--line);vertical-align:top}.wexv td.n,.wexv th.n{text-align:right;white-space:nowrap}
.wexv tr:last-child td{border-bottom:0}
.wexv code,.wexv .mono{font:12px ui-monospace,SFMono-Regular,Menlo,monospace}
.wexv .muted{color:var(--muted)}.wexv .bad{color:var(--bad)}.wexv .good{color:var(--good)}.wexv .warn{color:var(--warn)}
.wexv .pill{display:inline-block;padding:1px 8px;border-radius:99px;font-size:12px;background:var(--accent-s);color:var(--accent)}
.wexv .pill.bad{background:var(--bad-s);color:var(--bad)}.wexv .pill.warn{background:var(--warn-s);color:var(--warn)}.wexv .pill.good{background:var(--good-s);color:var(--good)}
.wexv-bar{height:8px;border-radius:4px;background:var(--line);overflow:hidden;min-width:60px}.wexv-bar i{display:block;height:100%;background:var(--accent)}
.wexv-bar.r i{background:var(--bad)}.wexv-bar.g i{background:var(--good)}
.wexv-grid{display:grid;grid-template-columns:1fr 1fr;gap:14px}@media(max-width:900px){.wexv-grid{grid-template-columns:1fr}}
.wexv-hm{display:grid;grid-template-columns:minmax(0,1fr) 340px;gap:14px;align-items:start}@media(max-width:1100px){.wexv-hm{grid-template-columns:1fr}}
.wexv-stage{position:relative;overflow:auto;max-height:78vh;border:1px solid var(--line);border-radius:10px;background:#fff}
.wexv-stage iframe{display:block;border:0;background:#fff}
.wexv-stage canvas{position:absolute;left:0;top:0;pointer-events:none}
.wexv-box{position:absolute;border:2px solid;border-radius:4px;pointer-events:auto;cursor:help}
.wexv-box b{position:absolute;left:-2px;top:-20px;font-size:11px;line-height:16px;padding:0 5px;border-radius:4px;color:#fff;white-space:nowrap}
.wexv-box.hl{outline:3px solid var(--accent);outline-offset:2px;z-index:5}
.wexv-ctl{display:flex;flex-wrap:wrap;gap:8px;align-items:center;margin-bottom:10px}
.wexv-seg{display:inline-flex;border:1px solid var(--line);border-radius:8px;overflow:hidden}.wexv-seg button{border:0;border-radius:0;border-right:1px solid var(--line)}.wexv-seg button:last-child{border-right:0}.wexv-seg button.on{background:var(--accent);color:#fff}
.wexv-legend{height:8px;width:140px;border-radius:4px;background:linear-gradient(90deg,rgb(30,60,255),rgb(0,190,255),rgb(40,220,110),rgb(255,225,0),rgb(255,35,0))}
.wexv-fun{display:grid;grid-template-columns:200px 1fr 130px;gap:10px;align-items:center;padding:6px 0}
.wexv-fun .bar{height:26px;border-radius:6px;background:var(--accent-s);position:relative;overflow:hidden}.wexv-fun .bar i{position:absolute;left:0;top:0;bottom:0;background:var(--accent);opacity:.85}.wexv-fun .bar span{position:relative;padding:0 8px;line-height:26px;font-weight:600;color:var(--text)}
.wexv-fun.worst .bar i{background:var(--bad)}
.wexv-hint{border-left:3px solid var(--accent);background:var(--accent-s);padding:8px 12px;border-radius:0 8px 8px 0;margin:0 0 12px;color:var(--text)}
.wexv-hint.bad{border-color:var(--bad);background:var(--bad-s)}
.wexv-info{display:inline-block;width:16px;height:16px;border-radius:50%;background:var(--accent-s);color:var(--accent);font-size:11px;text-align:center;line-height:16px;cursor:help;margin-left:4px;font-weight:700}
.wexv details>summary{cursor:pointer;color:var(--muted)}
.wexv-empty{padding:30px;text-align:center;color:var(--muted)}
.wexv-spark{display:flex;align-items:flex-end;gap:3px;height:48px}.wexv-spark i{flex:1;background:var(--accent);border-radius:2px 2px 0 0;min-height:2px;opacity:.85}
.wexv-fb{display:inline-flex;gap:6px;align-items:center;font-size:12px}
.wexv textarea{width:100%;font:12px ui-monospace,monospace;min-height:80px}
.wexv-steprow{display:grid;grid-template-columns:28px 1fr;gap:10px}.wexv-stepn{width:28px;height:28px;border-radius:50%;background:var(--accent);color:#fff;text-align:center;line-height:28px;font-weight:700;font-size:13px}
`;
	const INFO = {
		rage: "Злые клики (rage clicks): человек быстро кликает 3+ раза в одно место. Обычно элемент «не реагирует» или тормозит, и пользователь злится.",
		dead: "Мёртвые клики (dead clicks): клик по тому, что выглядит нажимаемым (кнопка, ссылка, карточка), но через 0.6 сек на странице ничего не изменилось. Либо кнопка сломана/тормозит, либо элемент только выглядит кликабельным.",
		funnel: "Воронка — цепочка шагов, которые человек должен пройти (например, корзина → доставка → оплата → успех). Показывает, сколько людей дошло до каждого шага и где больше всего отваливаются.",
		scroll: "Показывает, какая доля посетителей доскролливает до каждой высоты страницы. Красное — видят почти все, синее — почти никто.",
		cursor: "Путь курсора: где мышь проводила больше времени. Обычно совпадает с тем, куда человек смотрит."
	};
	const info = (k) => "<span class=\"wexv-info\" title=\"" + esc(INFO[k]) + "\">?</span>";
	const bar = (v, cls) => "<div class=\"wexv-bar " + (cls || "") + "\"><i style=\"width:" + Math.max(0, Math.min(100, v)) + "%\"></i></div>";
	const empty = (t) => "<div class=\"wexv-empty\">" + t + "</div>";
	let cssDone = false;
	function mount(target, opts) {
		opts = opts || {};
		const doc = global.document;
		const el = typeof target === "string" ? doc.querySelector(target) : target;
		if (!el) throw new Error("WexMonitoringViewer: контейнер не найден");
		if (!cssDone) {
			const st = doc.createElement("style");
			st.textContent = CSS;
			doc.head.appendChild(st);
			cssDone = true;
		}
		el.classList.add("wexv");
		const S = {
			all: [],
			tab: "overview",
			range: "all",
			dev: "all",
			loading: false,
			err: "",
			loaded: 0,
			hm: {
				path: null,
				mode: "click",
				layer: "page",
				radius: 26,
				opacity: .8,
				gain: 1,
				dev: null
			},
			form: null,
			funnels: [],
			fsel: null,
			goals: opts.goals || DEFAULT_GOALS,
			evFilter: ""
		};
		try {
			S.funnels = JSON.parse(global.localStorage.getItem("wexv:funnels") || "[]");
		} catch (e) {
			S.funnels = [];
		}
		const saveFunnels = () => {
			try {
				global.localStorage.setItem("wexv:funnels", JSON.stringify(S.funnels));
			} catch (e) {}
		};
		const pageUrl = opts.pageUrl || ((p) => p);
		let timer = null, heatCtx = null;
		const view = () => {
			const from = S.range === "all" ? 0 : Date.now() - {
				"24h": 864e5,
				"7d": 6048e5,
				"30d": 2592e6
			}[S.range];
			return filterEvents(S.all, {
				from,
				dev: S.dev
			});
		};
		async function load() {
			if (opts.events) {
				S.all = prepare(opts.events.slice());
				return;
			}
			if (!opts.source) return;
			S.loading = true;
			S.err = "";
			render();
			try {
				const r = await global.fetch(opts.source, { cache: "no-store" });
				if (!r.ok) throw new Error("HTTP " + r.status);
				S.all = prepare(parseText(await r.text()));
			} catch (e) {
				S.err = "Не удалось загрузить данные: " + e.message;
			}
			S.loading = false;
			S.loaded = Date.now();
		}
		async function reload() {
			await load();
			render();
		}
		function render() {
			const ev = view();
			el.innerHTML = "<div class=\"wexv-top\"><div class=\"wexv-title\">Wex Monitoring</div><select data-a=\"range\">" + [
				["all", "Всё время"],
				["24h", "24 часа"],
				["7d", "7 дней"],
				["30d", "30 дней"]
			].map((o) => "<option value=\"" + o[0] + "\"" + (S.range === o[0] ? " selected" : "") + ">" + o[1] + "</option>").join("") + "</select><select data-a=\"dev\">" + [
				["all", "Все устройства"],
				["desktop", "Десктоп"],
				["tablet", "Планшет"],
				["mobile", "Мобильные"]
			].map((o) => "<option value=\"" + o[0] + "\"" + (S.dev === o[0] ? " selected" : "") + ">" + o[1] + "</option>").join("") + "</select>" + (opts.source ? "<button data-a=\"reload\">Обновить</button>" : "") + "<button data-a=\"file\">Файл…</button><input type=\"file\" data-a=\"filein\" hidden accept=\".json,.ndjson,.txt\"><span class=\"muted\">" + fmtN(ev.length) + " событий</span></div><div class=\"wexv-tabs\">" + [
				["overview", "Обзор"],
				["heat", "Heatmap"],
				["forms", "Формы и чекаут"],
				["funnels", "Воронки"],
				["issues", "Проблемы"],
				["events", "События"]
			].map((t) => "<button class=\"wexv-tab" + (S.tab === t[0] ? " on" : "") + "\" data-tab=\"" + t[0] + "\">" + t[1] + "</button>").join("") + "</div><div data-body>" + (S.err ? "<div class=\"wexv-hint bad\">" + esc(S.err) + "</div>" : "") + (S.loading ? empty("Загрузка…") : !S.all.length ? empty("Нет данных. Откройте сайт с трекером или загрузите файл событий.") : "") + "</div>";
			if (!S.all.length || S.loading) return;
			const body = el.querySelector("[data-body]");
			heatCtx = null;
			body.insertAdjacentHTML("beforeend", {
				overview: tOverview,
				heat: tHeat,
				forms: tForms,
				funnels: tFunnels,
				issues: tIssues,
				events: tEvents
			}[S.tab](ev));
			if (S.tab === "heat") afterHeat(ev);
		}
		function tOverview(ev) {
			const o = overview(ev, S.goals);
			const dev = o.devices;
			const kp = (v, l) => "<div class=\"wexv-kpi\"><b>" + v + "</b><span>" + l + "</span></div>";
			const maxD = Math.max.apply(null, o.daily.map((d) => d.n).concat([1]));
			let h = "<div class=\"wexv-kpis\">" + kp(fmtN(o.sessions), "сессий") + kp(fmtN(o.visitors), "посетителей") + kp(fmtN(o.pageviews), "просмотров") + kp(fmtDur(o.avgEng), "активное время на странице") + kp(o.bounce + "%", "отказы") + o.goals.slice(0, 3).map((g) => kp(g.rate + "%", esc(g.name) + " · " + g.sessions)).join("") + "</div>";
			if (o.cart) {
				const c = o.cart;
				h += "<div class=\"wexv-card\"><h2>Корзина</h2><div class=\"wexv-kpis\" style=\"margin:0\">" + kp(fmtN(c.sessions), "сессий с корзиной") + kp(fmtN(c.ordered), "оформили") + kp(c.abandonRate + "%", "бросили корзину (" + c.abandoned + ")") + kp(fmtN(Math.round(c.abandonedValue)), "сумма брошенных") + kp(fmtN(c.adds), "добавлений") + "</div>" + (c.topItems.length ? "<p class=\"muted\" style=\"margin:10px 0 0\">Чаще всего остаются в брошенных корзинах: " + c.topItems.map((i) => "<code>" + esc(i.name) + "</code> ×" + i.n).join(", ") + "</p>" : "") + "</div>";
			}
			h += "<div class=\"wexv-grid\"><div class=\"wexv-card\"><h2>Страницы</h2><table><tr><th>Путь</th><th class=\"n\">Просм.</th><th class=\"n\">Входы</th><th class=\"n\">Время</th><th class=\"n\">Скролл</th></tr>" + o.pages.slice(0, 12).map((p) => "<tr><td><a href=\"#\" data-heat=\"" + esc(p.path) + "\" title=\"Открыть heatmap\">" + esc(p.path) + "</a></td><td class=\"n\">" + p.views + "</td><td class=\"n\">" + p.entry + "</td><td class=\"n\">" + fmtDur(p.avgEng) + "</td><td class=\"n\">" + Math.round(p.avgScroll) + "%</td></tr>").join("") + "</table></div><div><div class=\"wexv-card\"><h2>Сессии по дням</h2><div class=\"wexv-spark\">" + o.daily.map((d) => "<i title=\"" + d.day + ": " + d.n + "\" style=\"height:" + Math.max(4, d.n / maxD * 100) + "%\"></i>").join("") + "</div></div><div class=\"wexv-card\"><h2>Источники</h2><table>" + o.sources.map((s) => "<tr><td>" + esc(s.name) + "</td><td class=\"n\">" + s.n + "</td></tr>").join("") + "</table></div><div class=\"wexv-card\"><h2>Устройства</h2>" + [
				"desktop",
				"tablet",
				"mobile"
			].map((d) => "<div style=\"display:grid;grid-template-columns:100px 1fr 50px;gap:8px;align-items:center;margin:4px 0\"><span>" + DEV_NAME[d] + "</span>" + bar(pct(dev[d] || 0, o.sessions)) + "<span class=\"n muted\">" + (dev[d] || 0) + "</span></div>").join("") + "</div></div></div>";
			return h;
		}
		function tHeat(ev) {
			const o = overview(ev, S.goals);
			const H = S.hm;
			if (!o.pages.length) return empty("Нет просмотров страниц");
			if (!H.path || !o.pages.some((p) => p.path === H.path)) H.path = o.pages[0].path;
			const devs = [
				"desktop",
				"tablet",
				"mobile"
			].filter((d) => ev.some((e) => e.type === "pageview" && e.path === H.path && e.dev === d));
			if (!H.dev || devs.indexOf(H.dev) === -1) H.dev = devs[0] || "desktop";
			const layers = layersFor(ev, H.path, H.dev);
			if (H.layer !== "page" && layers.indexOf(H.layer) === -1) H.layer = "page";
			return "<div class=\"wexv-ctl\"><select data-a=\"hpath\">" + o.pages.map((p) => "<option value=\"" + esc(p.path) + "\"" + (p.path === H.path ? " selected" : "") + ">" + esc(p.path) + " (" + p.views + ")</option>").join("") + "</select><span class=\"wexv-seg\">" + devs.map((d) => "<button data-a=\"hdev\" data-v=\"" + d + "\" class=\"" + (H.dev === d ? "on" : "") + "\">" + DEV_NAME[d] + "</button>").join("") + "</span><span class=\"wexv-seg\">" + [
				["click", "Клики"],
				["elements", "Элементы"],
				["move", "Курсор"],
				["scroll", "Скролл"],
				["rage", "Rage"],
				["dead", "Dead"]
			].map((m) => "<button data-a=\"hmode\" data-v=\"" + m[0] + "\" class=\"" + (H.mode === m[0] ? "on" : "") + "\">" + m[1] + "</button>").join("") + "</span><select data-a=\"hlayer\"><option value=\"page\">Слой: страница</option>" + layers.map((l) => "<option value=\"" + esc(l) + "\"" + (H.layer === l ? " selected" : "") + ">Слой: " + esc(l) + "</option>").join("") + "</select><label class=\"muted\">радиус <input type=\"range\" min=\"10\" max=\"70\" value=\"" + H.radius + "\" data-a=\"hr\"></label><label class=\"muted\">яркость <input type=\"range\" min=\"3\" max=\"30\" value=\"" + Math.round(H.gain * 10) + "\" data-a=\"hg\"></label><span class=\"wexv-legend\" title=\"мало → много\"></span></div>" + (H.mode === "scroll" ? "<div class=\"wexv-hint\">" + INFO.scroll + "</div>" : H.mode === "rage" ? "<div class=\"wexv-hint\">" + INFO.rage + "</div>" : H.mode === "dead" ? "<div class=\"wexv-hint\">" + INFO.dead + "</div>" : H.mode === "move" ? "<div class=\"wexv-hint\">" + INFO.cursor + "</div>" : "") + "<div class=\"wexv-hm\"><div><div class=\"wexv-stage\" data-stage></div><div class=\"muted\" data-hmnote style=\"margin-top:6px\"></div></div><div class=\"wexv-card\" data-hot></div></div>";
		}
		function afterHeat(ev) {
			const H = S.hm, stage = el.querySelector("[data-stage]"), hot = el.querySelector("[data-hot]");
			const isLayer = H.layer !== "page";
			const probe = heat(ev, {
				path: H.path,
				dev: H.dev,
				mode: H.mode === "scroll" || H.mode === "elements" ? "click" : H.mode,
				layer: H.layer,
				W: DEV_W[H.dev]
			});
			const W = Math.round(probe.medW || DEV_W[H.dev]);
			const els = elements(ev, {
				path: H.path,
				dev: H.dev,
				layer: H.layer
			});
			const maxC = els.length ? els[0].clicks : 1;
			hot.innerHTML = "<h2>Самые нагруженные элементы</h2>" + (els.length ? "<table><tr><th>Элемент</th><th class=\"n\">Клики</th><th class=\"n\">%</th></tr>" + els.slice(0, 15).map((r, i) => "<tr data-hl=\"" + i + "\" style=\"cursor:pointer\"><td><div class=\"mono\" title=\"" + esc(r.sel) + "\">" + esc(shortSel(r.sel)) + "</div>" + (r.text ? "<div class=\"muted\">«" + esc(r.text) + "»</div>" : "") + (r.rage ? " <span class=\"pill bad\">rage " + r.rage + "</span>" : "") + (r.dead ? " <span class=\"pill warn\">dead " + r.dead + "</span>" : "") + bar(r.clicks / maxC * 100) + "</td><td class=\"n\">" + r.clicks + "</td><td class=\"n\">" + r.share + "%</td></tr>").join("") + "</table>" : empty("Кликов нет"));
			const note = el.querySelector("[data-hmnote]");
			if (isLayer) {
				const w = W, h = Math.round(median(ev.filter((e) => e.type === "click" && e.lay === H.layer && e.path === H.path).map((e) => e.h)) || 700);
				const lk = Math.min(1, Math.max(.3, (stage.clientWidth - 2) / w));
				stage.innerHTML = "<div style=\"position:relative;overflow:hidden;width:" + w * lk + "px;height:" + h * lk + "px\"><div style=\"position:relative;transform-origin:0 0;transform:scale(" + lk + ");width:" + w + "px;height:" + h + "px;background:repeating-conic-gradient(#f1f1f5 0 25%,#fff 0 50%) 0 0/24px 24px\"><canvas data-cv width=\"" + w + "\" height=\"" + h + "\"></canvas></div></div>";
				const cv = stage.querySelector("canvas");
				const d = heat(ev, {
					path: H.path,
					dev: H.dev,
					mode: H.mode === "elements" || H.mode === "scroll" ? "click" : H.mode,
					layer: H.layer,
					W: w
				});
				paintHeat(cv, d.pts, H.radius, H.opacity, H.gain);
				note.textContent = "Слой «" + H.layer + "»: координаты внутри окна браузера (" + w + "×" + h + "), " + d.n + " точек.";
				return;
			}
			const k = Math.min(1, Math.max(.3, (stage.clientWidth - 2) / W));
			stage.innerHTML = "<div data-sizer style=\"position:relative;overflow:hidden;width:" + W * k + "px;height:" + Math.round(probe.medH || 900) * k + "px\"><div style=\"position:relative;width:" + W + "px;transform-origin:0 0;transform:scale(" + k + ");\"><iframe name=\"wexm-viewer\" data-if scrolling=\"no\" src=\"" + esc(pageUrl(H.path)) + "\" style=\"width:" + W + "px;height:" + Math.round(probe.medH || 900) + "px\"></iframe><div data-ov style=\"position:absolute;left:0;top:0;width:" + W + "px\"><canvas data-cv></canvas><div data-boxes></div></div></div></div>";
			const ifr = stage.querySelector("iframe"), cv = stage.querySelector("canvas"), boxes = stage.querySelector("[data-boxes]");
			const draw = () => {
				let h = Math.round(probe.medH || 900), idoc = null;
				try {
					idoc = ifr.contentDocument;
					if (idoc && idoc.documentElement) h = Math.max(h, idoc.documentElement.scrollHeight, idoc.body ? idoc.body.scrollHeight : 0);
				} catch (e) {
					idoc = null;
				}
				ifr.style.height = h + "px";
				stage.querySelector("[data-sizer]").style.height = h * k + "px";
				cv.width = W;
				cv.height = h;
				stage.querySelector("[data-ov]").style.height = h + "px";
				boxes.innerHTML = "";
				if (H.mode === "scroll") {
					const r = scrollReach(ev, {
						path: H.path,
						dev: H.dev
					}, h);
					paintScroll(cv, r, H.opacity);
					note.textContent = r.views + " просмотров. " + (r.views ? "75% доходят до " + Math.round(r.marks[.75]) + "px, 50% — до " + Math.round(r.marks[.5]) + "px, 25% — до " + Math.round(r.marks[.25]) + "px." : "");
				} else if (H.mode === "elements") {
					cv.getContext("2d").clearRect(0, 0, cv.width, cv.height);
					let shown = 0;
					els.slice(0, 40).forEach((r, i) => {
						let node = null;
						try {
							node = idoc && idoc.querySelector(r.sel);
						} catch (e) {}
						if (!node) return;
						const b = node.getBoundingClientRect();
						if (!b.width) return;
						const t = r.clicks / maxC;
						const col = "hsl(" + Math.round(220 - 220 * t) + ",85%,45%)";
						boxes.insertAdjacentHTML("beforeend", "<div class=\"wexv-box\" data-box=\"" + i + "\" style=\"left:" + b.left + "px;top:" + b.top + "px;width:" + b.width + "px;height:" + b.height + "px;border-color:" + col + ";background:" + col.replace("hsl", "hsla").replace(")", ",.14)") + "\" title=\"" + esc(r.sel) + "\"><b style=\"background:" + col + "\">" + r.clicks + " · " + r.share + "%</b></div>");
						shown++;
					});
					note.textContent = idoc ? shown + " из " + Math.min(40, els.length) + " элементов найдено на странице." : "Страница недоступна для разметки элементов (другой origin?) — смотрите таблицу справа.";
				} else {
					const d = heat(ev, {
						path: H.path,
						dev: H.dev,
						mode: H.mode,
						layer: "page",
						W
					});
					paintHeat(cv, d.pts, H.radius, H.opacity, H.gain);
					note.textContent = d.n + " точек · ширина окна ≈ " + W + "px · высота страницы ≈ " + h + "px";
				}
			};
			heatCtx = { draw };
			if (ifr.contentDocument && ifr.contentDocument.readyState === "complete" && ifr.contentDocument.body) setTimeout(draw, 250);
			ifr.addEventListener("load", () => setTimeout(draw, 350));
			hot.querySelectorAll("[data-hl]").forEach((tr) => {
				tr.addEventListener("mouseenter", () => {
					const b = boxes.querySelector("[data-box=\"" + tr.getAttribute("data-hl") + "\"]");
					if (b) b.classList.add("hl");
				});
				tr.addEventListener("mouseleave", () => boxes.querySelectorAll(".hl").forEach((x) => x.classList.remove("hl")));
				tr.addEventListener("click", () => {
					const b = boxes.querySelector("[data-box=\"" + tr.getAttribute("data-hl") + "\"]");
					if (b) stage.scrollTo({
						top: Math.max(0, b.offsetTop - 120),
						behavior: "smooth"
					});
				});
			});
		}
		function tForms(ev) {
			const fs = forms(ev);
			if (!fs.length) return "<div class=\"wexv-card\">" + empty("Нет данных по формам.<br>Добавьте <code>data-wexm-form=\"checkout\"</code> на форму или контейнер степпера (или используйте обычный &lt;form&gt;).") + "</div>";
			if (!S.form || !fs.some((f) => f.name === S.form)) S.form = fs[0].name;
			const F = fs.find((f) => f.name === S.form);
			const kp = (v, l, c) => "<div class=\"wexv-kpi\"><b class=\"" + (c || "") + "\">" + v + "</b><span>" + l + "</span></div>";
			let h = "<div class=\"wexv-ctl\"><select data-a=\"form\">" + fs.map((f) => "<option value=\"" + esc(f.name) + "\"" + (f.name === S.form ? " selected" : "") + ">" + esc(f.name) + " (" + f.starts + " стартов)</option>").join("") + "</select></div>";
			h += "<div class=\"wexv-kpis\">" + kp(F.views, "открыли форму") + kp(F.starts, "начали заполнять") + kp(F.done, "завершили" + (F.doneMode ? "" : " (по submit)"), "good") + kp(F.abandonRate + "%", "бросили (" + F.abandoned + ")", F.abandonRate > 50 ? "bad" : "") + kp(fmtDur(F.avgDur), "время до завершения") + kp(F.errors, "ошибок валидации", F.errors ? "warn" : "") + "</div>";
			if (F.worstField) h += "<div class=\"wexv-hint bad\">Чаще всего бросают на поле <b>" + esc(F.worstField.label || F.worstField.field) + "</b> (<code>" + esc(F.worstField.field) + "</code>)" + (F.steps.length > 1 ? ", шаг " + esc(F.worstField.step) + (F.worstField.stepName ? " «" + esc(F.worstField.stepName) + "»" : "") : "") + " — " + F.worstField.n + " раз.</div>";
			else if (F.worstStep && F.worstStep.dropped) h += "<div class=\"wexv-hint bad\">Больше всего теряем на шаге <b>" + esc(F.worstStep.n) + "</b>: " + F.worstStep.dropped + " брошено.</div>";
			if (!F.doneMode) h += "<div class=\"wexv-hint\">Успех считается по событию <code>submit</code>. Вызовите <code>WexMonitoring.formDone(\"" + esc(F.name) + "\")</code> после реального успеха (ответ сервера) — тогда статистика будет точной.</div>";
			const maxR = Math.max.apply(null, F.steps.map((s) => s.reached).concat([1]));
			F.steps.forEach((s, i) => {
				const next = F.steps[i + 1];
				h += "<div class=\"wexv-card\"><div class=\"wexv-steprow\"><div class=\"wexv-stepn\">" + esc(s.n) + "</div><div><h2 style=\"margin:0\">" + (s.name ? esc(s.name) : "Шаг " + esc(s.n)) + "</h2><div class=\"muted\">дошли: <b>" + s.reached + "</b> · прошли дальше: <b>" + s.passed + "</b> · бросили здесь: <b class=\"" + (s.dropped ? "bad" : "") + "\">" + s.dropped + "</b> (" + pct(s.dropped, s.reached) + "%)</div>" + bar(s.reached / maxR * 100, s.dropped / Math.max(1, s.reached) > .3 ? "r" : "") + "</div></div>";
				if (s.fields.length) h += "<table style=\"margin-top:10px\"><tr><th>Поле</th><th class=\"n\">Трогали</th><th class=\"n\">Заполнено</th><th class=\"n\">Пропустили<br><span class=\"muted\" style=\"text-transform:none\">(ушли дальше пустым)</span></th><th class=\"n\">Бросили пустым</th><th class=\"n\">Бросили на нём</th><th class=\"n\">Время</th><th class=\"n\">Правок</th><th class=\"n\">Ошибки</th></tr>" + s.fields.map((f) => "<tr><td><b>" + esc(f.l || f.k) + "</b>" + (f.rq ? " <span class=\"pill warn\">обяз.</span>" : "") + "<div class=\"mono muted\">" + esc(f.k) + " · " + esc(f.t) + "</div></td><td class=\"n\">" + f.touchedRate + "%</td><td class=\"n\">" + f.filledRate + "%</td><td class=\"n " + (f.blankPassed && f.rq ? "bad" : "") + "\">" + f.blankPassed + "</td><td class=\"n " + (f.blankLeftRate > 40 ? "bad" : "") + "\">" + f.blankLeft + "</td><td class=\"n " + (f.lastHere ? "bad" : "") + "\">" + f.lastHere + "</td><td class=\"n\">" + fmtDur(f.avgMs) + "</td><td class=\"n\">" + Math.round(f.avgChg * 10) / 10 + "</td><td class=\"n " + (f.inv ? "warn" : "") + "\">" + f.inv + "</td></tr>").join("") + "</table>";
				else h += "<p class=\"muted\" style=\"margin:10px 0 0\">Полей на этом шаге не зафиксировано.</p>";
				h += "</div>";
				if (next) h += "<div class=\"muted\" style=\"text-align:center;margin:-6px 0 8px\">↓ " + pct(next.reached, s.reached) + "% дошли до следующего шага</div>";
			});
			return h;
		}
		function allFunnels(ev) {
			return autoFunnels(ev).concat(S.funnels);
		}
		function tFunnels(ev) {
			const list = allFunnels(ev);
			if (!S.fsel || !list.some((f) => f.id === S.fsel)) S.fsel = list.length ? list[0].id : null;
			const F = list.find((f) => f.id === S.fsel);
			let h = "<div class=\"wexv-hint\">" + INFO.funnel + "</div><div class=\"wexv-ctl\"><select data-a=\"fsel\">" + list.map((f) => "<option value=\"" + esc(f.id) + "\"" + (f.id === S.fsel ? " selected" : "") + ">" + esc(f.name) + (f.auto ? " (авто)" : "") + "</option>").join("") + "</select><button data-a=\"fnew\">+ Новая воронка</button>" + (F && !F.auto ? "<button data-a=\"fedit\">Изменить</button><button data-a=\"fdel\">Удалить</button>" : "") + "</div>";
			if (S.fedit) {
				const f = S.fedit;
				h += "<div class=\"wexv-card\"><h2>" + (f.isNew ? "Новая воронка" : "Редактирование") + "</h2><input data-a=\"fname\" value=\"" + esc(f.name) + "\" placeholder=\"Название\" style=\"width:100%;margin-bottom:8px\">" + f.steps.map((s, i) => "<div class=\"wexv-ctl\"><span class=\"muted\">" + (i + 1) + "</span><select data-a=\"ftype\" data-i=\"" + i + "\">" + [
					["page", "Страница"],
					["event", "Событие"],
					["click", "Клик"],
					["modal", "Модалка"],
					["form", "Форма"]
				].map((t) => "<option value=\"" + t[0] + "\"" + (s.type === t[0] ? " selected" : "") + ">" + t[1] + "</option>").join("") + "</select><input data-a=\"fval\" data-i=\"" + i + "\" value=\"" + esc(s.value) + "\" placeholder=\"" + {
					page: "/cart или /product/*",
					event: "add_to_cart",
					click: "#buy или «Купить»",
					modal: "cart",
					form: "checkout:2 | checkout:start | checkout:done"
				}[s.type] + "\" style=\"flex:1;min-width:180px\"><input data-a=\"flabel\" data-i=\"" + i + "\" value=\"" + esc(s.label || "") + "\" placeholder=\"подпись\"><button data-a=\"fstepdel\" data-i=\"" + i + "\">×</button></div>").join("") + "<div class=\"wexv-ctl\"><button data-a=\"fstepadd\">+ Шаг</button><button class=\"pri\" data-a=\"fsave\">Сохранить</button><button data-a=\"fcancel\">Отмена</button></div></div>";
			}
			if (!F) return h + "<div class=\"wexv-card\">" + empty("Воронок пока нет. Нажмите «Новая воронка» или соберите данные по формам/корзине — предложим автоматически.") + "</div>";
			const R = funnel(ev, F.steps);
			h += "<div class=\"wexv-card\"><h2>" + esc(F.name) + "</h2>" + R.rows.map((r, i) => "<div class=\"wexv-fun" + (i === R.worst && r.drop ? " worst" : "") + "\"><div><b>" + esc(r.label) + "</b>" + (i ? "<div class=\"muted\">" + (r.medianGap ? "медиана: " + fmtDur(r.medianGap) : "") + "</div>" : "") + "</div><div class=\"bar\"><i style=\"width:" + r.fromFirst + "%\"></i><span>" + r.count + " · " + r.fromFirst + "%</span></div><div class=\"muted\">" + (i ? (r.drop ? "<span class=\"bad\">−" + r.drop + "</span> · " : "") + r.fromPrev + "% от пред." : "старт") + "</div></div>").join("") + "</div>";
			if (R.worst > 0 && R.rows[R.worst].drop) h += "<div class=\"wexv-hint bad\">Больше всего теряем между «" + esc(R.rows[R.worst - 1].label) + "» и «" + esc(R.rows[R.worst].label) + "»: −" + R.rows[R.worst].drop + " (" + (100 - R.rows[R.worst].fromPrev) + "%).</div>";
			return h;
		}
		function tIssues(ev) {
			const I = issues(ev);
			const tbl = (rows, extra) => rows.length ? "<table><tr><th>Элемент</th><th class=\"n\">Раз</th><th class=\"n\">Сессий</th><th>Страницы</th></tr>" + rows.slice(0, 12).map((r) => "<tr><td class=\"mono\" title=\"" + esc(r.sel) + "\">" + esc(shortSel(r.sel)) + "</td><td class=\"n\">" + r.n + "</td><td class=\"n\">" + r.sessions + "</td><td class=\"muted\">" + r.paths.map(esc).join(", ") + "</td></tr>").join("") + "</table>" : "<p class=\"muted\">Не обнаружено 👍</p>";
			const vc = (v, g, p) => v == null ? "<td class=\"n muted\">—</td>" : "<td class=\"n " + (v <= g ? "good" : v <= p ? "warn" : "bad") + "\">" + (v < 10 ? Math.round(v * 1e3) / 1e3 : Math.round(v)) + "</td>";
			return "<div class=\"wexv-grid\"><div class=\"wexv-card\"><h2>Rage clicks " + info("rage") + "</h2>" + tbl(I.rage) + "</div><div class=\"wexv-card\"><h2>Dead clicks " + info("dead") + "</h2>" + tbl(I.dead) + "</div></div><div class=\"wexv-card\"><h2>JS-ошибки</h2>" + (I.errors.length ? "<table><tr><th>Ошибка</th><th class=\"n\">Раз</th><th class=\"n\">Сессий</th><th>Где</th></tr>" + I.errors.slice(0, 15).map((r) => "<tr><td><span class=\"pill bad\">" + esc(r.kind) + "</span> " + esc(r.message) + (r.stack ? "<details><summary>stack</summary><pre class=\"mono\" style=\"white-space:pre-wrap\">" + esc(r.stack) + "</pre></details>" : "") + "</td><td class=\"n\">" + r.n + "</td><td class=\"n\">" + r.sessions + "</td><td class=\"muted\">" + esc(r.src ? r.src + (r.line ? ":" + r.line : "") : "") + "<br>" + r.paths.map(esc).join(", ") + "</td></tr>").join("") + "</table>" : "<p class=\"muted\">Ошибок нет 👍</p>") + "</div><div class=\"wexv-card\"><h2>Скорость загрузки (75-й перцентиль)</h2>" + (I.vitals.length ? "<table><tr><th>Страница</th><th class=\"n\">Замеров</th><th class=\"n\">LCP, мс</th><th class=\"n\">FCP, мс</th><th class=\"n\">CLS</th><th class=\"n\">INP, мс</th><th class=\"n\">TTFB, мс</th></tr>" + I.vitals.slice(0, 12).map((v) => "<tr><td>" + esc(v.path) + "</td><td class=\"n\">" + v.n + "</td>" + vc(v.lcp, 2500, 4e3) + vc(v.fcp, 1800, 3e3) + vc(v.cls, .1, .25) + vc(v.inp, 200, 500) + vc(v.ttfb, 800, 1800) + "</tr>").join("") + "</table><p class=\"muted\">Зелёный — хорошо, жёлтый — требует внимания, красный — плохо (пороги Google).</p>" : "<p class=\"muted\">Данных нет.</p>") + "</div>";
		}
		function tEvents(ev) {
			const evs = ev.filter((e) => e.type === "event");
			const by = groupBy(evs, (e) => e.name);
			const rows = Array.from(by.entries()).map(([n, l]) => {
				const pv = {};
				l.forEach((e) => {
					Object.keys(e.props || {}).forEach((k) => bump(pv, k + "=" + e.props[k]));
				});
				return {
					n,
					count: l.length,
					sessions: new Set(l.map((e) => e.sid)).size,
					props: top(pv, 4)
				};
			}).sort((a, b) => b.count - a.count);
			const types = {};
			ev.forEach((e) => bump(types, e.type));
			const q = S.evFilter;
			const log = ev.filter((e) => !q || e.type === q).slice(-150).reverse();
			return "<div class=\"wexv-card\"><h2>Custom events</h2>" + (rows.length ? "<table><tr><th>Событие</th><th class=\"n\">Раз</th><th class=\"n\">Сессий</th><th>Топ свойств</th></tr>" + rows.map((r) => "<tr><td><b>" + esc(r.n) + "</b></td><td class=\"n\">" + r.count + "</td><td class=\"n\">" + r.sessions + "</td><td class=\"muted mono\">" + r.props.map((p) => esc(p.name) + " ×" + p.n).join(" · ") + "</td></tr>").join("") + "</table>" : "<p class=\"muted\">Нет custom-событий. Используйте <code>WexMonitoring.track(\"name\", {…})</code>, <code>data-track</code> или <code>w-track</code>.</p>") + "</div><div class=\"wexv-card\"><div class=\"wexv-ctl\"><h2 style=\"margin:0;margin-right:auto\">Поток событий</h2><select data-a=\"evf\"><option value=\"\">все типы</option>" + Object.keys(types).sort().map((t) => "<option value=\"" + t + "\"" + (q === t ? " selected" : "") + ">" + t + " (" + types[t] + ")</option>").join("") + "</select></div><table>" + log.map((e) => "<tr><td class=\"mono muted\" style=\"white-space:nowrap\">" + new Date(e.ts).toLocaleTimeString() + "</td><td><span class=\"pill\">" + esc(e.type) + "</span></td><td class=\"mono\">" + esc(e.path || "") + "</td><td class=\"mono muted\">" + esc(summ(e)) + "</td></tr>").join("") + "</table></div>";
		}
		function summ(e) {
			const skip = {
				type: 1,
				ts: 1,
				pid: 1,
				path: 1,
				sid: 1,
				vid: 1,
				env: 1,
				ua: 1,
				site: 1,
				dev: 1,
				fields: 1,
				pts: 1,
				uid: 1,
				stack: 1
			};
			return Object.keys(e).filter((k) => !skip[k] && e[k] != null).slice(0, 8).map((k) => k + "=" + (typeof e[k] === "object" ? JSON.stringify(e[k]).slice(0, 60) : String(e[k]).slice(0, 60))).join(" ");
		}
		el.addEventListener("click", (e) => {
			const t = e.target.closest("[data-tab],[data-a],[data-heat]");
			if (!t) return;
			if (t.hasAttribute("data-tab")) {
				S.tab = t.getAttribute("data-tab");
				render();
				return;
			}
			if (t.hasAttribute("data-heat")) {
				e.preventDefault();
				S.hm.path = t.getAttribute("data-heat");
				S.tab = "heat";
				render();
				return;
			}
			const a = t.getAttribute("data-a"), v = t.getAttribute("data-v");
			if (a === "reload") reload();
			else if (a === "file") el.querySelector("[data-a=\"filein\"]").click();
			else if (a === "hdev") {
				S.hm.dev = v;
				render();
			} else if (a === "hmode") {
				S.hm.mode = v;
				render();
			} else if (a === "fnew") {
				S.fedit = {
					isNew: true,
					id: "u" + Date.now(),
					name: "Моя воронка",
					steps: [{
						type: "page",
						value: "/",
						label: ""
					}, {
						type: "event",
						value: "",
						label: ""
					}]
				};
				render();
			} else if (a === "fedit") {
				const f = S.funnels.find((x) => x.id === S.fsel);
				if (f) {
					S.fedit = JSON.parse(JSON.stringify(f));
					render();
				}
			} else if (a === "fdel") {
				S.funnels = S.funnels.filter((x) => x.id !== S.fsel);
				saveFunnels();
				render();
			} else if (a === "fstepadd") {
				S.fedit.steps.push({
					type: "event",
					value: "",
					label: ""
				});
				render();
			} else if (a === "fstepdel") {
				S.fedit.steps.splice(+t.getAttribute("data-i"), 1);
				render();
			} else if (a === "fcancel") {
				S.fedit = null;
				render();
			} else if (a === "fsave") {
				const f = S.fedit;
				f.steps = f.steps.filter((s) => s.value);
				if (f.steps.length < 2) return;
				S.funnels = S.funnels.filter((x) => x.id !== f.id).concat([{
					id: f.id,
					name: f.name || "Воронка",
					steps: f.steps
				}]);
				S.fsel = f.id;
				S.fedit = null;
				saveFunnels();
				render();
			}
		});
		el.addEventListener("input", (e) => {
			const t = e.target, a = t.getAttribute("data-a");
			if (a === "hr" || a === "hg") {
				if (a === "hr") S.hm.radius = +t.value;
				else S.hm.gain = +t.value / 10;
				if (heatCtx) heatCtx.draw();
			} else if (a === "fname") S.fedit.name = t.value;
			else if (a === "fval") S.fedit.steps[+t.getAttribute("data-i")].value = t.value;
			else if (a === "flabel") S.fedit.steps[+t.getAttribute("data-i")].label = t.value;
		});
		el.addEventListener("change", (e) => {
			const t = e.target, a = t.getAttribute("data-a");
			if (!a) return;
			if (a === "range") {
				S.range = t.value;
				render();
			} else if (a === "dev") {
				S.dev = t.value;
				render();
			} else if (a === "hpath") {
				S.hm.path = t.value;
				render();
			} else if (a === "hlayer") {
				S.hm.layer = t.value;
				render();
			} else if (a === "form") {
				S.form = t.value;
				render();
			} else if (a === "fsel") {
				S.fsel = t.value;
				render();
			} else if (a === "evf") {
				S.evFilter = t.value;
				render();
			} else if (a === "ftype") {
				S.fedit.steps[+t.getAttribute("data-i")].type = t.value;
				render();
			} else if (a === "filein" && t.files[0]) {
				const rd = new global.FileReader();
				rd.onload = () => {
					try {
						S.all = prepare(parseText(rd.result));
						S.err = "";
					} catch (x) {
						S.err = "Не удалось прочитать файл: " + x.message;
					}
					render();
				};
				rd.readAsText(t.files[0]);
			}
		});
		const inst = {
			reload,
			render,
			get events() {
				return S.all;
			},
			state: S,
			setEvents(list) {
				S.all = prepare(list.slice());
				render();
			},
			destroy() {
				clearInterval(timer);
				el.innerHTML = "";
				el.classList.remove("wexv");
			}
		};
		load().then(() => {
			render();
		});
		render();
		if (opts.refresh) timer = setInterval(reload, opts.refresh);
		return inst;
	}
	const version = VERSION;
	const analyze = {
		prepare,
		parseText,
		overview,
		forms,
		funnel,
		autoFunnels,
		issues,
		heat,
		elements,
		scrollReach,
		layersFor,
		matchStep
	};

exports.analyze = analyze;
exports.mount = mount;
exports.version = version;
});