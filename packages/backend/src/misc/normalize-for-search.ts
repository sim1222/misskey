// A stored tag has at most 128 characters. Normalization composes at most four
// characters into one, and a character has at most two UTF-16 units.
const maxSpellingLength = 128 * 4 * 2;

/**
 * The form in which tags are stored and looked up. Text longer than any spelling
 * of a stored tag matches none in either form, so it is only lowercased.
 */
export function normalizeForSearch(tag: string): string {
	// ref.
	// - https://analytics-note.xyz/programming/unicode-normalization-forms/
	// - https://maku77.github.io/js/string/normalize.html
	return (tag.length > maxSpellingLength ? tag : tag.normalize('NFKC')).toLowerCase();
}
