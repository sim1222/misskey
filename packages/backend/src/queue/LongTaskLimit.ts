export class LongTaskLimitError extends Error {
	constructor(max: number) {
		super(`${max} long tasks are already running`);
		this.name = 'LongTaskLimitError';
	}
}

/**
 * Lets at most `max` tasks run for longer than `graceMs`. Another task that gets there is told to stop through
 * its signal instead of having to wait, so that its job makes room for others and is retried later.
 */
export class LongTaskLimit {
	private readonly long = new Set<AbortController>();

	constructor(private readonly max: number, private readonly graceMs: number) {}

	public async run<T>(task: (signal: AbortSignal) => Promise<T>): Promise<T> {
		const stop = new AbortController();
		const timer = setTimeout(() => {
			if (this.long.size >= this.max) {
				stop.abort(new LongTaskLimitError(this.max));
			} else {
				this.long.add(stop);
			}
		}, this.graceMs);
		try {
			return await task(stop.signal);
		} finally {
			clearTimeout(timer);
			this.long.delete(stop);
		}
	}
}
