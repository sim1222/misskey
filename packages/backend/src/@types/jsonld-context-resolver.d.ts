declare module 'jsonld/lib/ContextResolver.js' {
	export default class ContextResolver {
		constructor(options: { sharedCache: Map<string, unknown> });
		public resolve(request: object): Promise<{ document: unknown }[]>;
	}
}
