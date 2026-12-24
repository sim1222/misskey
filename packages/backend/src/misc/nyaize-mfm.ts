import * as mfm from 'mfm-js';
import { nyaize } from './nyaize.js';

let last: { text: string; nyaized: string } | null = null;

/**
 * Applies `nyaize` to the plain text in an MFM text.
 *
 * The last result is reused, because a note is often packed for many viewers in a row.
 */
export function nyaizeMfm(text: string): string {
	if (last?.text !== text) {
		const nodes = mfm.parse(text);
		mfm.inspect(nodes, node => {
			if (node.type === 'text') {
				// TODO: quoteなtextはskip
				node.props.text = nyaize(node.props.text);
			}
		});
		last = { text, nyaized: mfm.toString(nodes) };
	}
	return last.nyaized;
}
