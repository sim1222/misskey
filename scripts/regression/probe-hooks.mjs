import { AsyncLocalStorage } from 'node:async_hooks';
import http from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
const errors = [];
function record(kind, reason) {
	errors.push({ kind, name: reason instanceof Error ? reason.name : typeof reason, message: reason instanceof Error ? reason.message : String(reason), origin: reason instanceof Error ? /\/built\/([^:)]+\.js)/.exec(reason.stack ?? '')?.[1] ?? '<external>' : '<external>' });
}
process.on('unhandledRejection', reason => record('unhandledRejection', reason));
process.on('uncaughtExceptionMonitor', reason => record('uncaughtException', reason));
// Counts pending setImmediate callbacks and pg queries so the harness can wait
// for work continued after an API response (notifications, antenna notes, unread
// markers). Work deferred with setTimeout, such as the 2-second unread checks in
// CreateNotificationService, NoteReadService, AntennaService and MessagingService,
// is not tracked; those callbacks only read and publish events.
let busy = 0;
let lastActivity = performance.now();
const begin = () => { busy++; lastActivity = performance.now(); };
const end = () => { busy--; lastActivity = performance.now(); };
const nativeSetImmediate = globalThis.setImmediate;
const nativeClearImmediate = globalThis.clearImmediate;
const queued = new WeakSet();
globalThis.setImmediate = function (callback, ...args) {
	begin();
	const handle = nativeSetImmediate(() => {
		queued.delete(handle);
		try { callback(...args); } finally { end(); }
	});
	queued.add(handle);
	return handle;
};
// Keep util.promisify(setImmediate) and timers/promises semantics unchanged.
globalThis.setImmediate[promisify.custom] = nativeSetImmediate[promisify.custom];
globalThis.clearImmediate = function (handle) {
	if (queued.has(handle)) { queued.delete(handle); end(); }
	return nativeClearImmediate(handle);
};
// ChartManagementService writes the chart buffers on a 20-minute interval. Its
// callback is kept so the harness can run it on demand; the interval is still
// armed as the application asked.
const chartSaveInterval = 20 * 60 * 1000;
const chartSaveCallbacks = [];
const nativeSetInterval = globalThis.setInterval;
globalThis.setInterval = function (callback, delay, ...args) {
	if (delay === chartSaveInterval && typeof callback === 'function') chartSaveCallbacks.push(() => callback(...args));
	return nativeSetInterval(callback, delay, ...args);
};
// Requests tagged with x-regression-request count the pg queries issued in
// their async context, including work continued after the response and timers
// the request armed. Startup intervals and queue jobs run outside that context.
// A query that arrives after its request's count was read is reported as a
// runtime error, so a late timer cannot silently drop out of the count.
// Each counted query also keeps its statement text, in the order issued, with
// runs of whitespace collapsed; placeholders ($1, ...) stay as written and
// parameter values are never kept.
const requests = new AsyncLocalStorage();
const queryCounts = new Map();
function statementText(query) {
	const text = typeof query === 'string' ? query : query?.text;
	return typeof text === 'string' ? text.replace(/\s+/g, ' ').trim() : '<no statement text>';
}
const emit = http.Server.prototype.emit;
http.Server.prototype.emit = function (event, request, ...rest) {
	const id = event === 'request' ? request.headers['x-regression-request'] : undefined;
	if (typeof id !== 'string') return emit.call(this, event, request, ...rest);
	const store = { id, count: 0, texts: [], closed: false };
	queryCounts.set(id, store);
	return requests.run(store, () => emit.call(this, event, request, ...rest));
};
let pg;
try { pg = createRequire(resolve(process.cwd(), 'package.json'))('pg'); } catch {}
if (pg?.Client) {
	const query = pg.Client.prototype.query;
	pg.Client.prototype.query = function (...args) {
		begin();
		const request = requests.getStore();
		if (request?.closed) record('lateQuery', new Error(`query after the count of request ${request.id} was read`));
		else if (request) { request.count++; request.texts.push(statementText(args[0])); }
		let finished = false;
		const finish = () => { if (!finished) { finished = true; end(); } };
		const last = args.length - 1;
		if (typeof args[last] === 'function') {
			const callback = args[last];
			args[last] = function (...result) { finish(); return callback.apply(this, result); };
		} else if (args[0] && typeof args[0].callback === 'function') {
			const callback = args[0].callback;
			args[0].callback = function (...result) { finish(); return callback.apply(this, result); };
		}
		let result;
		try { result = query.apply(this, args); } catch (error) { finish(); throw error; }
		if (result && typeof result.then === 'function') result.then(finish, finish);
		else if (result && typeof result.once === 'function') { result.once('end', finish); result.once('error', finish); }
		return result;
	};
}
function whenIdle(quietMs = 50, timeoutMs = 8000) {
	const deadline = performance.now() + timeoutMs;
	return new Promise(done => {
		const check = () => {
			const now = performance.now();
			if (busy === 0 && now - lastActivity >= quietMs) return done({ kind: 'idle', timedOut: false });
			if (now > deadline) return done({ kind: 'idle', timedOut: true, busy });
			setTimeout(check, 10);
		};
		check();
	});
}

// Chart.prototype.save is wrapped on the first request, after the application has
// loaded the same module instance. Only the saves the interval callback starts
// during a request are collected, so a failing save at any other time still
// surfaces as an unhandled rejection.
let chartTracker;
async function trackChartSaves() {
	const { default: Chart } = await import(pathToFileURL(resolve(process.cwd(), 'built/core/chart/core.js')).href);
	const tracker = { started: null };
	const save = Chart.prototype.save;
	Chart.prototype.save = function (...args) {
		const result = save.apply(this, args);
		tracker.started?.push(result);
		return result;
	};
	return tracker;
}
async function saveCharts(timeoutMs = 15000) {
	const failed = error => ({ kind: 'chartsSaved', error });
	if (chartSaveCallbacks.length !== 1) return failed(`expected one chart save interval, found ${chartSaveCallbacks.length}`);
	let tracker;
	try {
		tracker = await (chartTracker ??= trackChartSaves());
	} catch (error) {
		chartTracker = undefined;
		return failed(`cannot track chart saves: ${error.message}`);
	}
	const started = [];
	tracker.started = started;
	try {
		chartSaveCallbacks[0]();
	} catch (error) {
		return failed(`chart save interval threw: ${error.message}`);
	} finally {
		tracker.started = null;
	}
	let timer;
	const timeout = new Promise(done => { timer = setTimeout(done, timeoutMs, null); });
	const results = await Promise.race([Promise.allSettled(started), timeout]);
	clearTimeout(timer);
	if (!results) return { kind: 'chartsSaved', saved: started.length, errors: [], timedOut: true };
	const errors = results.filter(result => result.status === 'rejected').map(({ reason }) => reason instanceof Error ? reason.message : String(reason));
	const { timedOut } = await whenIdle();
	return { kind: 'chartsSaved', saved: started.length, errors, timedOut };
}

// Test-process IPC only; no debug route or application code is added. Reading
// after readiness also avoids evaluating the legacy circular module graph twice.
process.on('message', async message => {
	if (message === 'regression:metadata') {
		const { default: endpoints } = await import(pathToFileURL(resolve(process.cwd(), 'built/server/api/endpoints.js')));
		// The temporary directory the application writes to, as it resolves it now.
		process.send({ kind: 'metadata', endpoints, tmpdir: tmpdir() });
	}
	if (message === 'regression:errors') process.send({ kind: 'runtimeErrors', errors });
	if (message === 'regression:idle') process.send(await whenIdle());
	if (message === 'regression:charts-save') process.send(await saveCharts());
	if (message?.type === 'regression:queries') {
		const store = queryCounts.get(message.id);
		queryCounts.delete(message.id);
		if (store) store.closed = true;
		const answer = { kind: 'queries', id: message.id, count: store?.count ?? null };
		// The statements are sent only when asked, so a count-only read stays small.
		if (message.texts === true) answer.texts = store?.texts ?? null;
		process.send(answer);
	}
});
