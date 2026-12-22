const blockTag = /([^\n])<\/?(?:h|br|p|ul|ol|li|blockquote|section|table|tr|div).*?(?:>([^\n])|(?=[\r\u2028\u2029])|$)/gs;
const anyTag = /<.*?(>|(?=[\r\u2028\u2029])|$)/gs;

/**
 * Turns the HTML of a feed item into the text of its snippet, still with character references.
 * The result is that of `stripHtml` of rss-parser: tags are removed, a block tag between two characters
 * leaves a line feed, and a line break other than a line feed ends an unfinished tag, which is then text.
 */
export function stripFeedTags(html: string): string {
	// A `<` without its `>` is matched up to where the search for the `>` ended, and kept: no `<` in between has one either.
	return html
		.replace(blockTag, (match, before: string, after?: string) => after === undefined ? match : `${before}\n${after}`)
		.replace(anyTag, (match, end: string) => end === '' ? match : '');
}
