import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';

// A style prefix followed by one or more fa-* tokens, as written in class attributes and icon strings.
// The prefix must not continue a name or a CSS selector (".fa-spin", "my-fa fa-x").
const iconClassPattern = /(?<![\w.-])(fa[srb]?|fa-(?:solid|regular|brands))((?:\s+fa-[a-z0-9-]+)+)/g;
const modifierPattern = /^(?:fw|spin|pulse|flip-[a-z]+|rotate-\d+|lg|xs|sm|\dx|border|inverse|pull-[a-z]+|beat|fade|shake|bounce|stack[-\w]*)$/;

/**
 * Lists the Font Awesome icons named in the given source texts.
 * Returns the sorted unique icons as "<prefix> fa-<name>" and, separately,
 * the sorted unique modifier tokens (fa-fw, fa-pulse, ...) found next to them.
 */
export function iconClassesIn(texts) {
	const icons = new Set();
	const modifiers = new Set();
	for (const text of texts) {
		for (const [, prefix, tokens] of text.matchAll(iconClassPattern)) {
			for (const token of tokens.trim().split(/\s+/)) {
				const name = token.slice('fa-'.length);
				if (modifierPattern.test(name)) modifiers.add(token);
				else icons.add(`${prefix} ${token}`);
			}
		}
	}
	return { icons: [...icons].sort(), modifiers: [...modifiers].sort() };
}

/**
 * Lists the Font Awesome icons that the .vue and .ts files under sourceRoot
 * (the client's src directory) name, as iconClassesIn does.
 */
export async function iconClasses(sourceRoot) {
	const files = (await readdir(sourceRoot, { recursive: true, withFileTypes: true }))
		.filter(entry => entry.isFile() && /\.(?:vue|ts)$/.test(entry.name))
		.map(entry => join(entry.parentPath, entry.name))
		.sort();
	return iconClassesIn(await Promise.all(files.map(file => readFile(file, 'utf8'))));
}
