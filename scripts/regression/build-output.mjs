import postcss from 'postcss';

/**
 * Rules that declare `-webkit-backdrop-filter` without `backdrop-filter`.
 * Chromium only reads the unprefixed property, so such a rule draws no blur there.
 * Lightning CSS (Vite 8's CSS minifier) keeps only the later of the two when the
 * unprefixed declaration comes first, which is how these rules appear in a build.
 */
export function prefixedOnlyBackdropFilters(css) {
	const rules = [];
	postcss.parse(css).walkRules(rule => {
		const properties = new Set(rule.nodes.filter(node => node.type === 'decl').map(node => node.prop.toLowerCase()));
		if (properties.has('-webkit-backdrop-filter') && !properties.has('backdrop-filter')) {
			rules.push({ selector: rule.selector, line: rule.source.start.line, column: rule.source.start.column });
		}
	});
	return rules;
}

/** The stylesheets a Vite build manifest references, in first-seen order. */
export function manifestStylesheets(manifest) {
	const files = new Set();
	for (const chunk of Object.values(manifest)) {
		if (chunk.file.endsWith('.css')) files.add(chunk.file);
		for (const file of chunk.css ?? []) files.add(file);
	}
	return [...files];
}
