# wex-monitoring: tracker + viewer

Два файла:

| Файл | Что делает |
|---|---|
| `wex-monitoring-tracker.js` | собирает статистику на странице и шлёт на ваш сервер (работает и без Wex) |
| `wex-monitoring-viewer.js` | показывает собранное: heatmap поверх настоящей страницы, формы/чекаут, воронки, проблемы |

Сервер между ними — ваш. `server-example/collector.js` — референс (принимает `POST /api/collect`, отдаёт `GET /api/events`).

## Сборка (rolldown)

Исходники — ES-модули с именованными экспортами (как остальные плагины), UMD делает rolldown. Положите оба файла в `src/plugins/monitoring/` и добавьте в `rolldown.config.js`:

```js
const monitoringTracker = createPluginConfigs('monitoring', 'wex-monitoring-tracker', 'WexMonitoring');
const monitoringViewer  = createPluginConfigs('monitoring', 'wex-monitoring-viewer',  'WexMonitoringViewer');
// …и в возвращаемый массив:
...monitoringTracker,
...monitoringViewer,
```
externals не нужны — плагины автономны (Wex не импортируют; директиву `w-track` регистрируют через глобал `Wex`/`jqvm`, если он есть).
Результат: `dist/plugins/wex-monitoring-tracker(.min).js` → глобал `WexMonitoring`, `wex-monitoring-viewer(.min).js` → `WexMonitoringViewer`. В Node viewer подключается через `require` (нужно для `analyze`).

## Подключение трекера

```html
<script src="wex-monitoring-tracker.js" data-endpoint="/api/collect" data-site="my-site" defer></script>
```

```js
// с Wex
$('#app').state(() => ({ storage: { cart: [] }, step: 1, ... }))
  .plugin(WexMonitoring.plugin({ endpoint: '/api/collect', site: 'my-site' }))
// view.track('name', {props}) · view.cart(state => state.storage.cart) · <button w-track="'signup', { plan: plan.id }">
// без Wex: <button data-track="signup" data-track-plan="pro">
```

Атрибуты `<script>`: `data-endpoint`, `data-site`, `data-storage` (local|session|memory), `data-domains`, `data-sample` (0..1), `data-consent`, `data-dnt`,
`data-spa`, `data-hash`, `data-keep-query`, `data-clicks`, `data-outbound`, `data-downloads`, `data-rage`, `data-dead`, `data-scroll`, `data-errors`,
`data-vitals`, `data-forms`, `data-modals`, `data-cursor` (`false` | `clicks`), `data-debug`.

Разметка: `data-wexm-ignore` — не писать клики/движение внутри; `data-wexm-nodead` — не считать dead click; `data-wexm-layer="имя"` — имя слоя (модалка/шапка) для heatmap.

## Формы и степпер (чекаут в 4 табах)

Трекер пишет **какие поля трогали, сколько времени, сколько правок, ошибки валидации, заполнено ли поле (да/нет), на каком шаге ушли**.
**Значения полей не читаются и не отправляются.**

```html
<!-- корень: <form> или любой контейнер с data-wexm-form -->
<form data-wexm-form="checkout" data-wexm-steps="4">
  <section w-if="step === 2" data-wexm-step="2" data-wexm-step-name="Доставка"> …поля… </section>
</form>
```

Как определяется шаг (по приоритету): панели `[data-wexm-step]` (та, что видна) → `[aria-current="step"]` / `[role=tab][aria-selected=true]` в корне.
Состояние степпера в Wex-state тоже подходит: `view.bindStep('checkout', state => state.step, { names: ['Корзина','Доставка','Оплата','Итог'] })`.
Исчезла форма из DOM (w-if), закрыли модалку (`hidden.bs.modal`) или ушли со страницы — незавершённая форма фиксируется как **брошенная** (`stage:"leave"`).

Успех лучше подтверждать явно: `WexMonitoring.formDone('checkout', { value })` после ответа сервера (`formFail(name, reason)` — при отказе).
Без `formDone` вьюер считает успехом `submit` и подскажет это.

## Корзина и любой state / storage

```js
view.cart(state => state.storage.cart)                // Wex storage / state; позиции { id, qty, price }
WexMonitoring.watchStorage('cart')                    // ключ Wex-storage (localStorage "JQVM_ls_cart") без привязки к view
WexMonitoring.watch('theme', state => state.theme, { view })   // любое значение
```
`cart` шлёт снимок `state{name:"cart"}` и события `cart_add` / `cart_remove` (по diff). Время события — момент изменения, не отправки.
Триггер: `$change` вью (работает и для shareState, и для `state.storage`); иначе опрос раз в 1.5 с. **Отдавайте только то, что можно хранить** — ПДн в getter не кладите.
Корзина в модалке: см. «Слои».

## Транспорт

`POST <endpoint>`, `Content-Type: text/plain;charset=UTF-8` (без CORS-preflight, работает `sendBeacon`), тело — JSON. 5xx/408/429 → клиент повторит
(backoff, потом офлайн-буфер в localStorage); остальные ответы = принято. Доставка at-least-once: **дедуплицируйте по `bid`**. User-Agent/IP берите из запроса.

```jsonc
{ "v":1, "site":"my-site", "vid":"…", "sid":"…", "uid":"…", "bid":"…", "sent":1795880868306, "sdk":"wexm/0.2.0",
  "env": { "sw","sh","vw","vh","dpr","lang","tz","touch","conn","host" }, "events":[ … ] }
```

## События

Общие поля: `type`, `ts` (мс), `pid` (просмотр страницы), `path`.

| type | Поля |
|---|---|
| `pageview` | `title`, `ref`, `utm{…}`, `nav` (hard/soft/back/restore/resume), `ns:1` (новая сессия), `n` |
| `leave` / `ping` | `dur` (видимое время), `eng` (активное), `scroll` (макс. %), `reason`, `final` |
| `click` | `x,y` (страница), `rx,ry` (внутри элемента, 0..1000), `sel`, `tag`, `text`, `ix`, `w,h` (окно), `dw,dh` (документ); в слое: `lay`, `fx:1`, `vx,vy` (координаты окна) |
| `move` | `t0`, `pts:[[dt,x,y],…]`, `w,h,dw,dh` |
| `rage` / `dead` | `x,y,sel,tag` (`rage` ещё `n`) |
| `scroll` | `depth` 25/50/75/100 |
| `outbound` / `download` | `url` (без query), `host` / `file` |
| `event` | `name`, `props` |
| `identify` | `traits` (id — в `uid` конверта) |
| `error` | `kind`, `message`, `src`, `line`, `col`, `stack` |
| `vitals` | `lcp,fcp,cls,inp,ttfb,navType` |
| **`form`** | `form`, `fid` (экземпляр), `stage` (`view`/`start`/`step`/`submit`/`leave`/`done`/`fail`), `step`, `stepName`, `steps`, `to`+`dir` (для `step`), `dur`, `last` (последнее поле), `sub`, `why`, `fields:[{k,t,l,foc,ms,chg,inv,fl,rq}]` |
| **`state`** | `name`, `val` (для `cart`: `{n,qty,value,items:[{id,qty,price}]}`) |
| **`modal`** | `key`, `action` (open/close), `dur` |

Поля `fields[]`: `k` ключ поля, `t` тип, `l` подпись, `foc` фокусов, `ms` время в поле, `chg` правок, `inv` ошибок валидации, `fl` заполнено (0/1), `rq` обязательное (0/1).

## Слои (модалки, fixed-шапка)

Координаты страницы для fixed-элементов не годятся (модалка не скроллится вместе со страницей). Поэтому клик внутри `position:fixed`, `dialog`, `.modal`,
`[role=dialog]` или `[data-wexm-layer]` пишется с `lay` (имя слоя), `fx:1`, `vx,vy`. Во вьюере слой выбирается списком «Слой».
Модалки Bootstrap/`w-modal` фиксируются автоматически (`shown.bs.modal` / `hidden.bs.modal`), иначе — `WexMonitoring.modal('cart', 'open' | 'close')`.

## Вьюер

```html
<div id="v"></div>
<script src="wex-monitoring-viewer.js"></script>
<script>WexMonitoringViewer.mount('#v', { source: '/api/events', goals: ['purchase'] })</script>
```
`source` — JSON-массив или NDJSON; можно `events: [...]` или загрузить файл кнопкой. `pageUrl(path)` — адрес страницы для heatmap (по умолчанию тот же origin).
Страница во вьюере открывается с `name="wexm-viewer"` — трекер в ней отключается и не портит статистику.
Heatmap: клики / элементы / путь курсора / скролл / rage / dead; ширина окна по устройствам; слои (модалка, шапка).
Вьюер читает события целиком в браузере — для большого объёма агрегируйте на сервере (формат тот же) или отдавайте `GET /api/events?from=…`.

## Словарь

- **Rage click** — 3+ быстрых клика в одно место: элемент не реагирует, человек злится.
- **Dead click** — клик по тому, что выглядит нажимаемым, но за 0.6 с на странице ничего не изменилось (кнопка сломана/тормозит или это не кнопка). Ложные срабатывания — у кнопок, которые только шлют запрос без видимой реакции: `data-wexm-nodead`.
- **Воронка** — цепочка шагов (корзина → доставка → оплата → успех): сколько людей дошло до каждого и где больше всего отваливаются. Считается внутри одной сессии, шаги по порядку.

## Приватность

Нет cookie; значения полей не читаются; текст кликов — только кнопки/ссылки, ≤40 симв., email и длинные числа маскируются; query не попадает в `path`/`ref`/`outbound`;
DNT и Global Privacy Control; `consent:true` — ничего до `optIn()`; `optOut()` переживает перезагрузку; `storage:'memory'` — без хранилища.

## Что дальше

Сделано: ядро, клики/скролл/ошибки/vitals, курсор, формы и степперы, корзина из state/storage, модалки и слои, воронки, вьюер.
Следующее: ошибки fetch/XHR, хук на `Wex.report`, фильтр ботов, агрегаты на сервере (SQLite) + API для вьюера, сравнение периодов, сегменты по UTM.
Позже/по необходимости: запись сессий (replay), A/B-флаги, снимок DOM как фон heatmap.
