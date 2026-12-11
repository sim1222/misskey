import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtemp, readFile, writeFile, rm, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createServer } from 'node:http';
import { chromium } from 'playwright-core';
const root = fileURLToPath(new URL('../../', import.meta.url));
const client = resolve(root, 'packages/client');
const require = createRequire(resolve(client, 'package.json'));
const { build } = await import(pathToFileURL(require.resolve('vite')).href);
const { default: vue } = await import(pathToFileURL(require.resolve('@vitejs/plugin-vue')).href);
const directory = await mkdtemp(join(tmpdir(), 'misskey-ui-contracts-'));
let browser, server;
const observations = [];
try {
 for (const name of ['tab', 'radios', 'date-list']) {
  const source = (await readFile(new URL(`fixtures/${name}-v12.vue.txt`, import.meta.url), 'utf8')).replace("'./radio.vue'", JSON.stringify(resolve(client, 'src/components/form/radio.vue')));
  await writeFile(join(directory, `reference-${name}.vue`), source);
 }
 await writeFile(join(directory, 'store.mjs'), "import { reactive } from 'vue'; export const defaultStore = { state: reactive({ animation: false }) };\n");
 await writeFile(join(directory, 'i18n.mjs'), "export const i18n = { t: (key, params) => key === 'monthAndDay' ? `${params.month}/${params.day}` : JSON.stringify([key, params]), ts: { _ago: { justNow: '_ago.justNow', future: '_ago.future' } } };\n");
 await writeFile(join(directory, 'ad.mjs'), "import { h } from 'vue'; export default { props: ['prefer'], setup: props => () => h('aside', { 'data-ad': props.prefer.join(',') }, 'Advertisement') };\n");
 await writeFile(join(directory, 'fixture.mjs'), `
import { createApp, h, ref, nextTick, Transition } from 'vue';
import Tab from ${JSON.stringify(resolve(client, 'src/components/MkTab.vue'))};
import Radios from ${JSON.stringify(resolve(client, 'src/components/form/radios.vue'))};
import DateList from ${JSON.stringify(resolve(client, 'src/components/MkDateSeparatedList.vue'))};
import Time from ${JSON.stringify(resolve(client, 'src/components/global/MkTime.vue'))};
import ReferenceTab from './reference-tab.vue';
import ReferenceRadios from './reference-radios.vue';
import ReferenceDateList from './reference-date-list.vue';
import { defaultStore } from './store.mjs';
let app, state, events, shown, trace;
// Records the frames and timeouts requested since the last traceSchedulers(), labelled frame#n and timeout#n, when their
// callbacks run, and each cancel with the labels of every request that had the same id: the ids of frames and timeouts
// are numbered separately, so a frame and a timeout can share one.
function installTrace() {
 const raw = { requestAnimationFrame: window.requestAnimationFrame.bind(window), cancelAnimationFrame: window.cancelAnimationFrame.bind(window), setTimeout: window.setTimeout.bind(window), clearTimeout: window.clearTimeout.bind(window) };
 const request = (kind, id, delay) => {
  const entry = { kind, id, delay, label: kind + '#' + (trace.requests.filter(item => item.kind === kind).length + 1), pending: true, generation: trace.generation };
  trace.requests.push(entry); trace.log.push(kind === 'timeout' ? { request: entry.label, delay } : { request: entry.label });
  return entry;
 };
 const run = entry => { entry.pending = false; if (entry.generation === trace.generation) trace.log.push({ run: entry.label }); };
 const cancel = (kind, id) => {
  const same = trace.requests.filter(item => item.id === id);
  const target = same.find(item => item.kind === kind && item.pending);
  if (target) target.pending = false;
  trace.log.push({ cancel: kind, id: same.map(item => item.label), cancelled: target?.label ?? null });
  return target;
 };
 window.requestAnimationFrame = callback => { let entry; const id = raw.requestAnimationFrame(time => { run(entry); callback(time); }); entry = request('frame', id); return id; };
 window.setTimeout = (callback, delay, ...args) => { let entry; const id = raw.setTimeout(() => { run(entry); callback(...args); }, delay); entry = request('timeout', id, delay); return id; };
 // Without a pending request of the matching kind, browsers ignore the id, where the fake clock of Playwright throws if
 // the id belongs to a request of the other kind.
 window.cancelAnimationFrame = id => { if (cancel('frame', id)) raw.cancelAnimationFrame(id); else try { raw.cancelAnimationFrame(id); } catch {} };
 window.clearTimeout = id => { if (cancel('timeout', id)) raw.clearTimeout(id); else try { raw.clearTimeout(id); } catch {} };
 return { raw, generation: 0, requests: [], log: [] };
}
window.uiFixture = {
 mount(reference, kind, options) {
  app?.unmount(); document.body.innerHTML = '<div id="host"></div>'; events = [];
  state = ref(options.modelValue ?? null); defaultStore.state.animation = options.animation ?? false;
  const component = kind === 'tab' ? (reference ? ReferenceTab : Tab) : kind === 'radios' ? (reference ? ReferenceRadios : Radios) : reference ? ReferenceDateList : DateList;
  const { choices, ...componentOptions } = options;
  app = createApp({ setup: () => () => h(component, { ...componentOptions, ...(!reference && (kind === 'tab' || kind === 'radios') ? { choices } : {}), modelValue: state.value,
   class: 'fixture-class', 'data-fixture': 'kept', 'onUpdate:modelValue': value => { events.push(value); state.value = value; },
  }, kind === 'date-list' ? { default: ({ item }) => [h('article', { class: 'note' }, item.id)] } : {
   default: () => options.choices.map((value, index) => h('option', { value }, String(value))), label: () => 'Label', caption: () => 'Caption',
  }) });
  for (const name of ['click-anime', 'size', 'adaptive-border']) app.directive(name, {});
  app.mount('#host');
 },
 async tick() { await nextTick(); await nextTick(); },
 read() {
  const host = document.querySelector('#host');
  function tree(node) {
   if (node.nodeType === Node.COMMENT_NODE) return null;
   if (node.nodeType === Node.TEXT_NODE) return node.textContent;
   return { tag: node.tagName, attrs: Object.fromEntries([...node.attributes].filter(attr => !attr.name.startsWith('data-v-')).map(attr => [attr.name, attr.value]).sort()), children: [...node.childNodes].map(tree).filter(value => value !== null) };
  }
  return { model: state.value, events: [...events], dom: [...host.childNodes].map(tree).filter(value => value !== null) };
 },
 mountTime(specs) {
  app?.unmount(); document.body.innerHTML = '<div id="host"></div>';
  app = createApp({ setup: () => () => specs.map(spec => h(Time, { time: spec.asDate ? new Date(spec.time) : spec.time, ...(spec.mode === undefined ? {} : { mode: spec.mode }) })) });
  app.mount('#host');
 },
 readTime() { return [...document.querySelectorAll('#host > time')].map(node => ({ title: node.getAttribute('title'), text: node.textContent })); },
 unmount() { app?.unmount(); app = null; },
 // A relative MkTime inside an element that leaves through a CSS transition, as in the drawers of the universal UI.
 mountLeavingTime(time) {
  app?.unmount(); document.body.innerHTML = '<div id="host"></div>'; shown = ref(true);
  const style = document.createElement('style');
  style.textContent = '.fixture-leave-leave-active{transition:opacity 50ms linear}.fixture-leave-leave-to{opacity:0}';
  document.head.append(style);
  app = createApp({ setup: () => () => h(Transition, { name: 'fixture-leave' }, { default: () => shown.value ? h('div', { class: 'leaving' }, [h(Time, { time, mode: 'relative' })]) : null }) });
  app.mount('#host');
 },
 hideLeaving() { shown.value = false; },
 // Starts a new trace and returns the untraced scheduler functions.
 traceSchedulers() {
  if (!trace) trace = installTrace();
  trace.generation++; trace.requests = []; trace.log = [];
  return trace.raw;
 },
 schedulerRequests() { return trace.requests.map(({ kind, id, delay, label, pending }) => ({ kind, id, delay, label, pending })); },
 drainSchedulers() { const log = trace.log; trace.log = []; return log; },
};
`);
 const output = await build({ configFile: false, root: directory, logLevel: 'error', plugins: [vue()], define: { 'process.env.NODE_ENV': '"production"', __VUE_OPTIONS_API__: 'true', __VUE_PROD_DEVTOOLS__: 'false' }, resolve: {
  alias: [
   { find: '@/store', replacement: join(directory, 'store.mjs') },
   { find: '@/i18n', replacement: join(directory, 'i18n.mjs') },
   { find: '@/components/global/MkAd.vue', replacement: join(directory, 'ad.mjs') },
   { find: 'vue', replacement: require.resolve('vue/dist/vue.runtime.esm-bundler.js') },
  ],
 }, build: { write: false, minify: false, lib: { entry: join(directory, 'fixture.mjs'), formats: ['es'], fileName: 'fixture' }, rollupOptions: { output: { inlineDynamicImports: true } } } });
 const outputs = Array.isArray(output) ? output.flatMap(item => item.output) : output.output;
 const assets = new Map(outputs.map(asset => ['/' + asset.fileName, asset.type === 'asset' ? asset.source : asset.code]));
 const script = outputs.find(asset => asset.type === 'chunk' && asset.isEntry).fileName;
 const styles = outputs.filter(asset => asset.fileName.endsWith('.css')).map(asset => `<link rel="stylesheet" href="/${asset.fileName}">`).join('');
 server = createServer((request, response) => {
  if (request.url === '/') { response.setHeader('content-type', 'text/html'); response.end(`${styles}<script type="module" src="/${script}"></script>`); return; }
  const asset = assets.get(request.url); if (asset == null) { response.statusCode = 404; response.end(); return; }
  response.setHeader('content-type', request.url.endsWith('.css') ? 'text/css' : 'text/javascript'); response.end(asset);
 });
 await new Promise((ok, fail) => { server.once('error', fail); server.listen(0, '127.0.0.1', ok); });
 const base = `http://127.0.0.1:${server.address().port}`;
 browser = await chromium.launch({ ...(process.env.REGRESSION_CHROMIUM ? { executablePath: process.env.REGRESSION_CHROMIUM } : {}), headless: true, args: ['--no-sandbox', '--disable-dev-shm-usage'] });
 const page = await browser.newPage();
 const errors = []; page.on('pageerror', error => errors.push(error.message));
 await page.route('**/*', route => new URL(route.request().url()).origin === base ? route.continue() : route.abort());
 await page.goto(base);
 try { await page.waitForFunction(() => !!window.uiFixture, undefined, { timeout: 5000 }); } catch (error) { throw new Error('UI fixture failed to initialize: ' + JSON.stringify(errors), { cause: error }); }
 const items = [
  { id: 'new', createdAt: '2026-01-03T01:00:00Z' },
  { id: 'middle', createdAt: '2026-01-03T00:00:00Z', _shouldInsertAd_: true },
  { id: 'old', createdAt: '2026-01-02T00:00:00Z', _shouldInsertAd_: true },
 ];
 const cases = [
  { name: 'string tabs', kind: 'tab', options: { modelValue: 'one', choices: ['one', 'two'] }, click: '#host button:last-child' },
  { name: 'nullable tabs', kind: 'tab', options: { modelValue: null, choices: [null, 'replies', 'files'] }, click: '#host button:last-child' },
  { name: 'string radio choices', kind: 'radios', options: { modelValue: 'one', choices: ['one', 'two'] }, click: '#host .novjtctn:last-child' },
  { name: 'numeric radio choices', kind: 'radios', options: { modelValue: 0, choices: [0, 1] }, click: '#host .novjtctn:last-child' },
  ...[false, true].flatMap(animation => [false, true].map(ad => ({ name: `date separators animation=${animation} ad=${ad}`, kind: 'date-list', options: { items, animation, ad, noGap: true, direction: 'up', reversed: true } }))),
 ];
 for (const testCase of cases) {
  const seen = [];
  for (const reference of [true, false]) {
   await page.evaluate(({ reference, testCase }) => window.uiFixture.mount(reference, testCase.kind, testCase.options), { reference, testCase });
   await page.evaluate(() => window.uiFixture.tick());
   const before = await page.evaluate(() => window.uiFixture.read());
   if (testCase.click) { await page.locator(testCase.click).click(); await page.evaluate(() => window.uiFixture.tick()); }
   const after = await page.evaluate(() => window.uiFixture.read());
   seen.push({ before, after });
  }
  assert.deepEqual(seen[1], seen[0], testCase.name);
  observations.push({ name: testCase.name, reference: seen[0], current: seen[1] });
 }
 // MkTime contract: every threshold of the relative and detail texts against a fixed clock, the three modes,
 // and dates formatted in the locale and time zone of the browser. The i18n stub renders t() calls as [key, params].
 const timeNow = Date.UTC(2026, 0, 3, 1, 0, 0);
 const ago = (key, n) => JSON.stringify([`_ago.${key}`, { n: String(n) }]);
 const justNow = '_ago.justNow', future = '_ago.future';
 // [seconds before the clock, relative text (null: the local date of the time), detail text in parentheses]
 const timeOffsets = [
  [-3600, future, future], [-1.001, future, future], [-1, justNow, justNow], [0, justNow, justNow], [9.999, justNow, justNow],
  [10, ago('secondsAgo', 10), ago('secondsAgo', 10)], [59.999, ago('secondsAgo', 59), ago('secondsAgo', 59)],
  [60, ago('minutesAgo', 1), ago('minutesAgo', 1)], [119, ago('minutesAgo', 1), ago('minutesAgo', 1)], [3599, ago('minutesAgo', 59), ago('minutesAgo', 59)],
  [3600, ago('hoursAgo', 1), ago('hoursAgo', 1)], [5399, ago('hoursAgo', 1), ago('hoursAgo', 1)], [5400, ago('hoursAgo', 2), ago('hoursAgo', 2)], [86399, ago('hoursAgo', 24), ago('hoursAgo', 24)],
  [86400, null, ago('daysAgo', 1)], [104400, null, ago('daysAgo', 1)], [561600, null, ago('daysAgo', 7)], [604799, null, ago('daysAgo', 7)],
  [604800, null, ago('weeksAgo', 1)], [907200, null, ago('weeksAgo', 2)], [2591999, null, ago('weeksAgo', 4)],
  [2592000, null, ago('monthsAgo', 1)], [3888000, null, ago('monthsAgo', 2)], [31535999, null, ago('monthsAgo', 12)],
  [31536000, null, ago('yearsAgo', 1)], [47303999, null, ago('yearsAgo', 1)], [47304000, null, ago('yearsAgo', 2)],
 ];
 const timeVariants = [{}, { mode: 'relative' }, { mode: 'absolute' }, { mode: 'detail' }, { mode: 'detail', asDate: true }];
 // now: the absolute text of the clock instant; dayBefore: the relative text 29 hours before it, whose local day depends on the zone.
 const timeZones = [
  { locale: 'en-US', timezoneId: 'Asia/Tokyo', now: '1/3/2026, 10:00:00 AM', dayBefore: '1/2/2026' },
  { locale: 'ja-JP', timezoneId: 'UTC', now: '2026/1/3 1:00:00', dayBefore: '2026/1/1' },
  { locale: 'en-US', timezoneId: 'America/New_York', now: '1/2/2026, 8:00:00 PM', dayBefore: '1/1/2026' },
 ];
 // ICU versions differ in the space before AM/PM (U+202F, U+00A0, or U+0020).
 const plainSpaces = text => text.replace(/[\u202f\u00a0]/g, ' ');
 async function openClockedFixture(view, setClock) {
  const context = await browser.newContext({ locale: view.locale, timezoneId: view.timezoneId });
  const clockedPage = await context.newPage();
  clockedPage.on('pageerror', error => errors.push(error.message));
  await clockedPage.route('**/*', route => new URL(route.request().url()).origin === base ? route.continue() : route.abort());
  await setClock(clockedPage.clock);
  await clockedPage.goto(base);
  try {
   await clockedPage.waitForFunction(() => !!window.uiFixture, undefined, { timeout: 5000 });
  } catch (error) {
   throw new Error(`UI fixture did not initialize (${view.locale} ${view.timezoneId}): ${errors.join('; ') || error.message}`);
  }
  return { context, page: clockedPage };
 }
 for (const view of timeZones) {
  const name = `MkTime ${view.locale} ${view.timezoneId}`;
  const { context, page: timePage } = await openClockedFixture(view, clock => clock.setFixedTime(timeNow));
  const times = timeOffsets.map(([seconds]) => new Date(timeNow - Math.round(seconds * 1000)).toISOString());
  await timePage.evaluate(specs => window.uiFixture.mountTime(specs), times.flatMap(time => timeVariants.map(variant => ({ time, ...variant }))));
  await timePage.evaluate(() => window.uiFixture.tick());
  const rendered = await timePage.evaluate(() => window.uiFixture.readTime());
  const local = await timePage.evaluate(({ times, view }) => times.map(time => ({ absolute: new Date(time).toLocaleString(view.locale, { timeZone: view.timezoneId }), date: new Date(time).toLocaleDateString(view.locale, { timeZone: view.timezoneId }) })), { times, view });
  const rows = timeOffsets.map((_, index) => rendered.slice(index * timeVariants.length, (index + 1) * timeVariants.length));
  const expected = timeOffsets.map(([, relative, detail], index) => {
   const { absolute, date } = local[index];
   return [relative ?? date, relative ?? date, absolute, `${absolute} (${detail})`, `${absolute} (${detail})`].map(text => ({ title: absolute, text }));
  });
  assert.deepEqual(rows, expected, name);
  const row = seconds => rows[timeOffsets.findIndex(([offset]) => offset === seconds)];
  assert.deepEqual([row(0)[2].text, row(104400)[1].text].map(plainSpaces), [view.now, view.dayBefore], name);
  observations.push({ name, clock: new Date(timeNow).toISOString(), variants: timeVariants, rows: rows.map((texts, index) => ({ seconds: timeOffsets[index][0], time: times[index], texts })) });
  await context.close();
 }
 {
  // A paused clock that advances only on request: the relative and detail texts are recomputed
  // every 10 seconds, so they hold for the first 9 seconds and change after 10.
  const name = 'MkTime texts follow the clock every 10 seconds';
  const { context, page: timePage } = await openClockedFixture(timeZones[0], clock => clock.install({ time: timeNow - 3_600_000 }));
  await timePage.clock.pauseAt(timeNow);
  const time = new Date(timeNow - 50_000).toISOString();
  await timePage.evaluate(specs => window.uiFixture.mountTime(specs), ['relative', 'detail', 'absolute'].map(mode => ({ time, mode })));
  const texts = async () => { await timePage.evaluate(() => window.uiFixture.tick()); return (await timePage.evaluate(() => window.uiFixture.readTime())).map(item => item.text); };
  const mounted = await texts();
  await timePage.clock.runFor(9_000);
  const after9s = await texts();
  await timePage.clock.runFor(1_100);
  const after10s = await texts();
  const absolute = mounted[2];
  assert.equal(plainSpaces(absolute), '1/3/2026, 9:59:10 AM', name);
  assert.deepEqual(mounted, [ago('secondsAgo', 50), `${absolute} (${ago('secondsAgo', 50)})`, absolute], name);
  assert.deepEqual(after9s, mounted, name);
  assert.deepEqual(after10s, [ago('minutesAgo', 1), `${absolute} (${ago('minutesAgo', 1)})`, absolute], name);
  observations.push({ name, clock: new Date(timeNow).toISOString(), time, mounted, after9s, after10s });
  await context.close();
 }
 const mkTimeStages = [
  {
   stage: 'first frame pending',
   mounted: [{ request: 'frame#1' }],
   unmounted: [{ cancel: 'frame', id: ['frame#1'], cancelled: 'frame#1' }],
   after: [],
  },
  {
   stage: 'timeout pending',
   mounted: [{ request: 'frame#1' }, { run: 'frame#1' }, { request: 'timeout#1', delay: 10000 }],
   unmounted: [{ cancel: 'timeout', id: ['timeout#1'], cancelled: 'timeout#1' }],
   after: [],
  },
  {
   stage: 'frame after the timeout pending',
   mounted: [{ request: 'frame#1' }, { run: 'frame#1' }, { request: 'timeout#1', delay: 10000 }, { run: 'timeout#1' }, { request: 'frame#2' }],
   unmounted: [{ cancel: 'frame', id: ['frame#2'], cancelled: 'frame#2' }],
   after: [],
  },
 ];
 const mkTimeUpdatingModes = ['relative', 'detail'];
 {
  // A relative or detail MkTime requests a frame, then a 10-second timeout followed by a frame, and so on. Each stage
  // unmounts it with another request pending and runs the clock 30 seconds further. One page per stage, so that a
  // schedule left running by a stage cannot reach the next one.
  const name = 'MkTime schedules on unmount';
  const time = new Date(timeNow - 50_000).toISOString();
  const stages = [];
  for (const [mode, index, stage] of mkTimeUpdatingModes.flatMap(mode => mkTimeStages.map(({ stage }, index) => [mode, index, stage]))) {
   const { context, page: timePage } = await openClockedFixture(timeZones[0], clock => clock.install({ time: timeNow - 3_600_000 }));
   await timePage.clock.pauseAt(timeNow);
   const drain = () => timePage.evaluate(() => window.uiFixture.drainSchedulers());
   await timePage.evaluate(({ time, mode }) => { window.uiFixture.traceSchedulers(); window.uiFixture.mountTime([{ time, mode }]); }, { time, mode });
   const mounted = await drain();
   if (index >= 1) {
    // The fake clock runs a frame at most 16 ms after its request: step until the first one has run, when the timeout
    // is requested.
    for (let step = 0; step < 32 && !mounted.some(entry => entry.run === 'frame#1'); step++) { await timePage.clock.runFor(1); mounted.push(...await drain()); }
   }
   if (index >= 2) { await timePage.clock.runFor(10_000); mounted.push(...await drain()); }
   await timePage.evaluate(() => window.uiFixture.unmount());
   const unmounted = await drain();
   await timePage.clock.runFor(30_000);
   stages.push({ mode, stage, mounted, unmounted, after: await drain() });
   await context.close();
  }
  assert.deepEqual(stages, mkTimeUpdatingModes.flatMap(mode => mkTimeStages.map(expected => ({ mode, ...expected }))), name);
  observations.push({ name, time, stages });
 }
 {
  // A <Transition> leave waits for two frames, then for the end of its CSS transition, before it removes the element,
  // while the MkTime inside unmounts at once; the drawers of the universal UI leave this way. Browsers number frames
  // and timers separately (Chromium counts each up from 1): here the first frame of the leave gets the id of the
  // pending MkTime timeout, as happens by chance.
  const name = 'MkTime inside a leaving transition';
  const { context, page: leavePage } = await openClockedFixture(timeZones[0], async () => {});
  const leave = await leavePage.evaluate(async time => {
   const fixture = window.uiFixture;
   const raw = fixture.traceSchedulers();
   const wait = ms => new Promise(ok => raw.setTimeout(ok, ms));
   const lastFrame = raw.requestAnimationFrame(() => {});
   raw.cancelAnimationFrame(lastFrame);
   let timer = 0;
   for (let step = 0; step < 10_000 && timer <= lastFrame + 10; step++) { timer = raw.setTimeout(() => {}, 0); raw.clearTimeout(timer); }
   fixture.mountLeavingTime(time);
   const mounted = [];
   for (let waited = 0; waited < 2000 && !mounted.some(entry => entry.delay === 10000); waited += 10) { await wait(10); mounted.push(...fixture.drainSchedulers()); }
   const timeout = fixture.schedulerRequests().find(item => item.delay === 10000);
   if (timeout == null) throw new Error('MkTime did not request its 10-second timeout');
   let frame = 0;
   for (let step = 0; step < 10_000 && frame < timeout.id - 1; step++) { frame = raw.requestAnimationFrame(() => {}); raw.cancelAnimationFrame(frame); }
   if (frame !== timeout.id - 1) throw new Error(`the next frame id cannot match the timeout id ${timeout.id}`);
   fixture.hideLeaving();
   await fixture.tick();
   const hidden = fixture.drainSchedulers();
   const deadline = performance.now() + 2000;
   while (document.querySelector('#host .leaving') && performance.now() < deadline) await wait(10);
   const left = document.querySelector('#host .leaving')?.className ?? null;
   // An element left behind because the unmount cancelled the first frame of the leave is the observed defect; any other
   // element still there is a leave that has not finished in time.
   if (left !== null && !hidden.some(entry => entry.cancelled === 'frame#2')) {
    const firstFrameRan = fixture.drainSchedulers().some(entry => entry.run === 'frame#2');
    throw new Error(`the leave did not finish within 2 s${firstFrameRan ? ' after its first frame ran' : ': its first frame has not run'} (classes: ${left})`);
   }
   return { mounted, hidden, left };
  }, new Date(timeNow - 50_000).toISOString());
  assert.deepEqual(leave, {
   mounted: [{ request: 'frame#1' }, { run: 'frame#1' }, { request: 'timeout#1', delay: 10000 }],
   hidden: [{ request: 'frame#2' }, { cancel: 'timeout', id: ['timeout#1', 'frame#2'], cancelled: 'timeout#1' }],
   left: null,
  }, name);
  observations.push({ name, ...leave });
  await context.close();
 }
 assert.deepEqual(errors, []);
 const reportDirectory = process.env.FRONTEND_REPORT_DIR ?? resolve(root, '.maintenance-frontend/latest');
 await mkdir(reportDirectory, { recursive: true });
 await writeFile(join(reportDirectory, 'ui-compatibility.json'), JSON.stringify({ reference: 'a2bf98497eedc02a43c9fcce7d3f58eb169a26cb', observations, errors }, null, 2) + '\n');
 console.log(`Frontend UI: ${cases.length} reference comparisons passed`);
 console.log(`Frontend UI: MkTime contract passed (${timeZones.length} zones x ${timeOffsets.length} offsets x ${timeVariants.length} variants, 10-second clock update)`);
 console.log(`Frontend UI: MkTime schedules recorded (${mkTimeStages.length} unmount stages x ${mkTimeUpdatingModes.length} modes, leaving transition)`);
} finally {
 await browser?.close(); if (server) await new Promise(ok => server.close(ok)); await rm(directory, { recursive: true, force: true });
}
