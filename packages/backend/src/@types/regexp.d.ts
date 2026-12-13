// Node 24 implements RegExp.escape, which predates its inclusion in our TypeScript lib.
interface RegExpConstructor {
	escape(value: string): string;
}
