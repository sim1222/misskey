type Quad = Record<'subject' | 'predicate' | 'graph', { value: string }> & {
	object: { value: string; language?: string; datatype?: { value: string } };
};

export type LdWorkLimits = {
	/** JSON values in the document. */
	values: number;
	/** Length of a key, and of a string in a `@context`. Everything that uses a term, or is in a map, repeats it. */
	contextString: number;
	/** Characters that contexts add to IRIs of other terms or contexts, which makes those longer than one string. */
	derivedCharacters: number;
	/** Terms copied and defined each time jsonld applies a context, which it does again for each node that needs it. */
	appliedTerms: number;
	/** Objects in the document, times the terms of its contexts: below a type with a context, each object copies them. */
	copiedTerms: number;
	/** Length of the longest string that can be the id of a node, times all values: each of its quads repeats it. */
	idCharacters: number;
	/** Path segments of one string: a relative id is resolved segment by segment. */
	pathSegments: number;
	/** Characters of all contexts fetched for the document. */
	fetchedCharacters: number;
	/** Characters of the canonicalized quads, which repeat the IRIs of their nodes and graphs. */
	quadCharacters: number;
	/** Lookups of the ids issued by canonicalization. They do not depend on how busy the process is. */
	canonicalizationSteps: number;
	/** Time until the requests for contexts are aborted. */
	totalMs: number;
};

export class LdWorkLimitError extends Error {
	constructor(reason: string) {
		super(`JSON-LD document with ${reason}`);
		this.name = 'LdWorkLimitError';
	}
}

/**
 * What the work on one received JSON-LD document may cost.
 *
 * Expansion and compaction run without interruption, so what they repeat is counted before they do it: the size
 * of the document, and each application of a context. Canonicalization looks up the ids it has issued at every
 * step, which is where its steps are counted.
 */
export class LdWorkLimit {
	/** Aborts the requests made for the document, and the work, when it has to stop before a limit is reached. */
	public readonly signal: AbortSignal;
	private objects = 0;
	private knownTerms = 0;
	private appliedTerms = 0;
	private derivedCharacters = 0;
	private fetchedCharacters = 0;
	private steps = 0;
	private error: LdWorkLimitError | null = null;
	private readonly measured = new WeakMap<object, ContextSize>();

	/** @param stop Stops the work before its limits are reached. */
	constructor(private readonly limits: LdWorkLimits, stop: AbortSignal) {
		this.signal = AbortSignal.any([AbortSignal.timeout(limits.totalMs), stop]);
	}

	/** Which limit the document reached. jsonld wraps the errors of its document loader, so ask here. */
	public get exceeded(): LdWorkLimitError | null {
		return this.error;
	}

	/** Counts the values of the document. */
	public addDocument(document: unknown): void {
		let values = 0;
		let longestId = 0;
		visit(document, value => {
			if (++values > this.limits.values) this.exceed(`more than ${this.limits.values} values`);
			if (value !== null && typeof value === 'object' && !Array.isArray(value)) this.objects++;
		}, (string, isKey) => {
			if (isKey && string.length > this.limits.contextString) this.exceed(`a key longer than ${this.limits.contextString}`);
			if (string.length > longestId && !/\s/.test(string)) longestId = string.length;
			if (string.length > this.limits.pathSegments && string.split('/').length > this.limits.pathSegments) this.exceed(`more than ${this.limits.pathSegments} path segments`);
		});
		if (longestId * values > this.limits.idCharacters) this.exceed('too many values for the length of its ids');
	}

	/** Counts a context that was fetched for the document, with everything around it. */
	public addFetched(document: unknown): void {
		const add = (characters: number): void => {
			this.fetchedCharacters += characters;
			if (this.fetchedCharacters > this.limits.fetchedCharacters) this.exceed(`more than ${this.limits.fetchedCharacters} characters of fetched contexts`);
		};
		visit(document, () => add(1), string => add(string.length));
	}

	/** Counts contexts that are applied one after the other, each on a copy of the terms that are defined already. */
	public addContexts(contexts: unknown[]): void {
		this.check();
		for (const context of contexts) {
			const size = this.measure(context);
			this.appliedTerms += this.knownTerms + size.definitions;
			this.derivedCharacters += size.derivedCharacters;
			if (this.appliedTerms > this.limits.appliedTerms) this.exceed(`more than ${this.limits.appliedTerms} terms of applied contexts`);
			if (this.derivedCharacters > this.limits.derivedCharacters) this.exceed(`more than ${this.limits.derivedCharacters} characters of derived IRIs`);
		}
	}

	private measure(context: unknown): ContextSize {
		if (context === null || typeof context !== 'object') return { definitions: 1, derivedCharacters: 0 };
		const known = this.measured.get(context);
		if (known) return known;
		const size = { definitions: 0, derivedCharacters: 0 };
		const pending = [context];
		for (let item = pending.pop(); item; item = pending.pop()) {
			// Its `@id` can then be relative without looking like a prefix.
			if ('@prefix' in item && !isAbsolute((item as { '@id'?: unknown })['@id'])) size.derivedCharacters += this.limits.contextString;
			const entries = Object.entries(item);
			// The contexts inside terms are copied with them, so the terms of all contexts count wherever they are.
			this.knownTerms += entries.length;
			size.definitions += entries.length;
			for (const [key, value] of entries) {
				// jsonld copies the list of defined terms to check a term that looks like an IRI.
				if (/:[^:]|\//.test(key)) size.definitions += entries.length;
				if (Math.max(key.length, typeof value === 'string' ? value.length : 0) > this.limits.contextString) this.exceed(`a context string longer than ${this.limits.contextString}`);
				size.derivedCharacters += derivedLength(key, value);
				if (value !== null && typeof value === 'object') pending.push(value);
			}
		}
		this.measured.set(context, size);
		if (this.objects * this.knownTerms > this.limits.copiedTerms) this.exceed('too many objects for the terms of its contexts');
		return size;
	}

	/** Counts what canonicalization serializes. */
	public addQuads(quads: Quad[]): void {
		let characters = 0;
		for (const { subject, predicate, object, graph } of quads) {
			characters += subject.value.length + predicate.value.length + graph.value.length;
			characters += object.value.length + (object.language?.length ?? 0) + (object.datatype?.value.length ?? 0);
		}
		if (characters > this.limits.quadCharacters) this.exceed(`more than ${this.limits.quadCharacters} characters of quads`);
	}

	/** Throws when the work has to stop. */
	public check(): void {
		this.signal.throwIfAborted();
	}

	/** The map for the ids that one canonicalization issues. Reading it throws when the work has to stop. */
	public canonicalIds(): Map<string, string> {
		return new CheckedMap(() => {
			this.check();
			if (++this.steps > this.limits.canonicalizationSteps) this.exceed(`more than ${this.limits.canonicalizationSteps} steps of canonicalization`);
		});
	}

	private exceed(reason: string): never {
		throw this.error = new LdWorkLimitError(reason);
	}
}

/** Visits every value of a document, and every string in it: keys can be ids too. */
function visit(document: unknown, onValue: (value: unknown) => void, onString: (string: string, isKey: boolean) => void): void {
	const pending = [document];
	while (pending.length) {
		const value = pending.pop();
		onValue(value);
		if (typeof value === 'string') onString(value, false);
		if (value === null || typeof value !== 'object') continue;
		for (const [key, child] of Object.entries(value)) {
			onString(key, true);
			pending.push(child);
		}
	}
}

type ContextSize = { definitions: number; derivedCharacters: number };

const isAbsolute = (iri: unknown): boolean => typeof iri === 'string' && /^(?:[a-z][a-z\d+.-]*:\/\/|_:)/i.test(iri);

/**
 * The characters that an entry of a context appends to another IRI when further entries can append to the result:
 * a relative `@vocab` or `@base`, a prefix that is not an absolute IRI, and a term of the form `prefix:suffix`.
 */
function derivedLength(key: string, value: unknown): number {
	if (key.includes(':')) return key.length;
	const canBeExtended = key === '@vocab' || key === '@base' || (typeof value === 'string' && /[:/?#[\]@]$/.test(value));
	return typeof value === 'string' && canBeExtended && !isAbsolute(value) ? value.length : 0;
}

class CheckedMap<K, V> extends Map<K, V> {
	constructor(private readonly check: () => void) {
		super();
	}

	public override has(key: K): boolean {
		this.check();
		return super.has(key);
	}

	public override get(key: K): V | undefined {
		this.check();
		return super.get(key);
	}
}
