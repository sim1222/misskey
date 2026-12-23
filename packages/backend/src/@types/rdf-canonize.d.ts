declare module 'rdf-canonize' {
	export function canonize(dataset: Awaited<ReturnType<typeof import('jsonld').toRDF>>, options: {
		algorithm: 'URDNA2015';
		format: 'application/n-quads';
		maxDeepIterations: number;
		canonicalIdMap?: Map<string, string>;
	}): Promise<string>;
}
