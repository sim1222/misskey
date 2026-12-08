import { setTimeout as delay } from 'node:timers/promises';

// The job options QueueService (and NoteCreateService/QueueProcessorService) use per queue.
const backoff = { type: 'apBackoff' };
export const queueJobOptions = {
	deliver: { attempts: 12, timeout: 60000, backoff, removeOnComplete: true, removeOnFail: true },
	inbox: { attempts: 8, timeout: 300000, backoff, removeOnComplete: true, removeOnFail: true },
	webhookDeliver: { attempts: 4, timeout: 60000, backoff, removeOnComplete: true, removeOnFail: true },
	db: { removeOnComplete: true, removeOnFail: true },
	objectStorage: { removeOnComplete: true, removeOnFail: true },
	endedPollNotification: { removeOnComplete: true },
	system: { removeOnComplete: true },
};

const poll = 25;
const trackers = new WeakMap();
const parse = value => { try { return JSON.parse(value); } catch { return value ?? null; } };

/** A plain job description that remembers (non-enumerably) the queue it belongs to. */
function describe(queue, job, extra = {}) {
	const value = { id: String(job.id), name: job.name, data: job.data, ...extra };
	Object.defineProperty(value, 'queue', { value: queue });
	return value;
}

/**
 * Subscribes once to the queue's global completed/failed events. Jobs are
 * removed on completion, so these events are the only record of their result;
 * call this before any job that is waited for can finish (the runner does it
 * at suite start).
 */
export function track(queue) {
	if (!trackers.has(queue)) {
		const outcomes = new Map();
		trackers.set(queue, (async () => {
			await queue.isReady?.();
			// Bull subscribes asynchronously when a global listener is added. Its
			// _registerEvent returns that subscription, so nothing published later is missed.
			await Promise.all(['global:completed', 'global:failed'].map(event => queue._registerEvent?.(event)));
			queue.on('global:completed', (id, result) => outcomes.set(String(id), { status: 'completed', result: parse(result) }));
			queue.on('global:failed', (id, reason) => outcomes.set(String(id), { status: 'failed', reason: String(reason) }));
			return outcomes;
		})());
	}
	return trackers.get(queue);
}

/**
 * Waits for the outcome of each job id: `completed` (with the parsed result),
 * `failed` (with the reason) or `delayed` (a failed attempt waiting for a retry;
 * Bull publishes no global event for it).
 */
async function outcomesOf(queue, ids, timeout) {
	const outcomes = await track(queue);
	const found = new Map();
	const deadline = Date.now() + timeout;
	for (;;) {
		for (const id of ids) {
			if (found.has(id)) continue;
			if (outcomes.has(id)) { found.set(id, outcomes.get(id)); outcomes.delete(id); continue; }
			const job = await queue.getJob(id);
			const state = job ? await job.getState() : null;
			if (state === 'delayed' && job.attemptsMade > 0) found.set(id, { status: 'delayed', reason: job.failedReason, attemptsMade: job.attemptsMade });
			else if (state === 'completed') found.set(id, { status: 'completed', result: job.returnvalue ?? null });
			else if (state === 'failed') found.set(id, { status: 'failed', reason: job.failedReason });
		}
		if (found.size === ids.length) return ids.map(id => found.get(id));
		if (Date.now() > deadline) throw new Error(`Timed out waiting for ${queue.name} jobs ${ids.filter(id => !found.has(id)).join(', ')}`);
		await delay(poll);
	}
}

const pendingJobs = async queue => (await queue.getJobs(['paused', 'waiting'], 0, -1, true)).filter(Boolean);

/** Pauses the queue globally: jobs the application adds stay paused until the queue resumes. */
export async function pause(queue) {
	await track(queue);
	await queue.pause();
}

/**
 * Pauses the queue, runs `action`, then polls the paused/waiting jobs until
 * `count` jobs added by the action match `match({ id, name, data })`. Returns
 * every matching job as `{ id, name, data }` in creation order; the queue stays
 * paused until release(). `settle` (e.g. the fixture's idle) runs after the action.
 */
export async function capture(queue, action, { match = () => true, count = 1, timeout = 15000, settle } = {}) {
	await pause(queue);
	try {
		const before = new Set((await pendingJobs(queue)).map(job => String(job.id)));
		await action();
		await settle?.();
		const deadline = Date.now() + timeout;
		for (;;) {
			const jobs = (await pendingJobs(queue)).filter(job => !before.has(String(job.id))).map(job => describe(queue, job)).filter(match);
			if (jobs.length >= count) return jobs;
			if (Date.now() > deadline) throw new Error(`Timed out capturing ${count} ${queue.name} jobs (matched ${jobs.length})`);
			await delay(poll);
		}
	} catch (error) {
		await queue.resume();
		throw error;
	}
}

/**
 * Resumes the queue and waits until each captured job completes, fails or is
 * delayed for a retry. Returns the jobs with `status` and `result` or `reason`.
 * With no jobs it only resumes the queue.
 */
export async function release(queue, jobs = [], { timeout = 15000, settle } = {}) {
	await track(queue);
	await queue.resume();
	const outcomes = await outcomesOf(queue, jobs.map(job => String(job.id)), timeout);
	await settle?.();
	return jobs.map((job, index) => describe(queue, job, outcomes[index]));
}

/** Removes captured (or delayed) jobs, retrying while a worker holds a job's lock. */
export async function remove(jobs, { timeout = 10000 } = {}) {
	for (const { queue, id } of jobs) {
		const deadline = Date.now() + timeout;
		for (;;) {
			const job = await queue.getJob(id);
			if (!job) break;
			try { await job.remove(); break; } catch (error) {
				if (Date.now() > deadline) throw new Error(`Could not remove ${queue.name} job ${id}`, { cause: error });
				await delay(poll);
			}
		}
	}
}

/**
 * Adds a job with the options the application uses for this queue (overridden
 * by `opts`) and waits for its outcome. Harness options: `promote` runs a
 * delayed job at once, `timeout`, `settle`. `name` is null for unnamed queues
 * (deliver, inbox, webhookDeliver, endedPollNotification).
 */
export async function inject(queue, name, data, { promote = false, timeout = 15000, settle, ...opts } = {}) {
	await track(queue);
	const options = { ...queueJobOptions[queue.name], ...opts };
	const job = name == null ? await queue.add(data, options) : await queue.add(name, data, options);
	if (promote) await job.promote();
	const [outcome] = await outcomesOf(queue, [String(job.id)], timeout);
	await settle?.();
	return describe(queue, job, outcome);
}

/** Waits until the queue has no waiting, paused or active jobs (and no delayed ones with `delayed: true`). */
export async function drained(queue, { timeout = 15000, delayed: includeDelayed = false } = {}) {
	const deadline = Date.now() + timeout;
	for (;;) {
		const counts = await queue.getJobCounts();
		const busy = (counts.waiting ?? 0) + (counts.active ?? 0) + (counts.paused ?? 0) + (includeDelayed ? counts.delayed ?? 0 : 0);
		if (busy === 0) return;
		if (Date.now() > deadline) throw new Error(`Timed out waiting for ${queue.name} to drain (${JSON.stringify(counts)})`);
		await delay(poll);
	}
}
