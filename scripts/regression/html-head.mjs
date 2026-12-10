import { createHash } from 'node:crypto';
import { normalizeHashedAssets } from './observations.mjs';

const attributeList = String.raw`((?:[^>"']|"[^"]*"|'[^']*')*)`;
const headStart = new RegExp(String.raw`<!--[\s\S]*?-->|<head(?=[\s>/])${attributeList}>`, 'gi');
// One scan in document order, so that tag-like text inside comments, titles, scripts and styles is never taken for an element.
const headToken = new RegExp([
	String.raw`<!--[\s\S]*?-->`,
	String.raw`<(script|style|title)(?=[\s>/])${attributeList}>([\s\S]*?)<\/\1\s*>`,
	String.raw`<(meta|link)(?=[\s>/])${attributeList}>`,
	String.raw`<\/head\s*>|<body(?=[\s>/])`,
	String.raw`<!--|<(?:script|style|title)(?=[\s>/])`,
].join('|'), 'gi');
const attribute = /([^\s"'>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
const namedEntities = { amp: '&', quot: '"', apos: '\'', lt: '<', gt: '>' };
const entity = /&(amp|quot|apos|lt|gt);|&#(\d+);|&#[xX]([0-9a-fA-F]+);/g;
const versionAssignment = /(\bvar\s+VERSION\s*=\s*")[^"]*"/g;
// The client entry is assigned as a bare file name, which `normalizeHashedAssets` (anchored at `/assets/`) does not see.
const clientEntryAssignment = /(\bCLIENT_ENTRY\s*=\s*")([\w.-]+?)-[\w-]{8}\.(\w+(?:\.\w+)*)"/g;

function decodeEntities(text) {
	return text.replace(entity, (match, name, decimal, hex) => {
		if (name) return namedEntities[name];
		const codePoint = Number.parseInt(decimal ?? hex, decimal ? 10 : 16);
		return codePoint > 0 && codePoint <= 0x10ffff ? String.fromCodePoint(codePoint) : match;
	});
}

function parseAttributes(source, mask) {
	const attributes = {};
	for (const [, name, doubleQuoted, singleQuoted, unquoted] of source.matchAll(attribute)) {
		const key = name.toLowerCase();
		if (key in attributes) continue;
		attributes[key] = mask(decodeEntities(doubleQuoted ?? singleQuoted ?? unquoted ?? ''));
	}
	return Object.fromEntries(Object.keys(attributes).sort().map(key => [key, attributes[key]]));
}

const sha256 = text => createHash('sha256').update(text).digest('hex');

/**
 * The elements of the document's `<head>` that shape a server-rendered page,
 * in document order, read without a DOM:
 *
 * - `<title>`: `{ tag: 'title', text }`, with character references decoded;
 * - `<meta>`, `<link>`, and `<script src>`: `{ tag, attributes }`;
 * - inline `<script>` and `<style>`: `{ tag, attributes?, sha256 }`, the hash
 *   of the body (`attributes` only when the element has any).
 *
 * `attributes` maps lowercased names, sorted, to values with `&amp;`, `&quot;`,
 * `&apos;`, `&lt;`, `&gt;` and numeric character references decoded (other
 * named references stay as written); a boolean attribute has the value `''`.
 *
 * Build- and release-specific text is masked so that the result survives a
 * rebuild: built client file paths go through `normalizeHashedAssets` in
 * attribute values, the title and the bodies; inline scripts get
 * `var VERSION = "<version>"` and `CLIENT_ENTRY = "<asset:<name>.<ext>>"`
 * before hashing; and, when `version` is given, every occurrence of it
 * becomes `<version>`.
 *
 * Elements after `</head>` or `<body>` are never read. Throws when there is no
 * `<head>` or when a comment, title, script or style in it is not closed.
 * @param {string} html
 * @param {{ version?: string }} [options]
 * @returns {Array<{ tag: string, text?: string, attributes?: Record<string, string>, sha256?: string }>}
 */
export function headElements(html, { version } = {}) {
	const mask = text => {
		const normalized = normalizeHashedAssets(text);
		return version ? normalized.split(version).join('<version>') : normalized;
	};
	headStart.lastIndex = 0;
	let start;
	while ((start = headStart.exec(html)) && start[0].startsWith('<!--'));
	if (!start) throw new Error('No <head> element in the HTML');

	const elements = [];
	headToken.lastIndex = headStart.lastIndex;
	for (let match; (match = headToken.exec(html));) {
		const [token, rawTag, rawAttributes, body, voidTag, voidAttributes] = match;
		if (voidTag) {
			elements.push({ tag: voidTag.toLowerCase(), attributes: parseAttributes(voidAttributes, mask) });
		} else if (rawTag) {
			const tag = rawTag.toLowerCase();
			const attributes = parseAttributes(rawAttributes, mask);
			if (tag === 'title') {
				elements.push({ tag, text: mask(decodeEntities(body)) });
			} else if (tag === 'script' && 'src' in attributes) {
				elements.push({ tag, attributes });
			} else {
				const text = tag === 'script' ? body.replace(versionAssignment, '$1<version>"').replace(clientEntryAssignment, '$1<asset:$2.$3>"') : body;
				elements.push({ tag, ...Object.keys(attributes).length ? { attributes } : {}, sha256: sha256(mask(text)) });
			}
		} else if (token === '<!--') {
			throw new Error('Unterminated comment in <head>');
		} else if (token.startsWith('<!--')) {
			continue;
		} else if (/^<(?:script|style|title)/i.test(token)) {
			throw new Error(`Unterminated ${token} element in <head>`);
		} else {
			break;
		}
	}
	return elements;
}
