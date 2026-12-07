import { createRequire } from 'node:module';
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
let pg;
try { pg = createRequire(resolve(process.cwd(), 'package.json'))('pg'); } catch {}
if (pg?.Client) {
	const query = pg.Client.prototype.query;
	pg.Client.prototype.query = function (...args) {
		begin();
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

// Test-process IPC only; no debug route or application code is added. Reading
// after readiness also avoids evaluating the legacy circular module graph twice.
process.on('message', async message => {
	if (message === 'regression:metadata') {
		const { default: endpoints } = await import(pathToFileURL(resolve(process.cwd(), 'built/server/api/endpoints.js')));
		process.send({ kind: 'metadata', endpoints });
	}
	if (message === 'regression:errors') process.send({ kind: 'runtimeErrors', errors });
	if (message === 'regression:idle') process.send(await whenIdle());
});
