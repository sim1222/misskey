import * as upstream from 'mfm-js';

export { extract, inspect, isMfmBlock, parseSimple, toString } from 'mfm-js';
export type {
	MfmBlock, MfmBold, MfmCenter, MfmCodeBlock, MfmEmojiCode, MfmFn, MfmHashtag, MfmInline,
	MfmInlineCode, MfmItalic, MfmLink, MfmMathBlock, MfmMathInline, MfmMention, MfmNode, MfmPlain,
	MfmQuote, MfmSearch, MfmSimpleNode, MfmSmall, MfmStrike, MfmText, MfmUnicodeEmoji, MfmUrl, NodeType,
} from 'mfm-js';

function normalizeLocalMentions(nodes: upstream.MfmNode[]): void {
	for (let i = 0; i < nodes.length; i++) {
		const node = nodes[i];
		if (node.type === 'mention' && node.props.host == null) {
			const dot = node.props.username.indexOf('.');
			if (dot > 0) {
				const username = node.props.username.slice(0, dot);
				const rest = node.props.username.slice(dot);
				node.props.username = username;
				node.props.acct = `@${username}`;
				nodes.splice(i + 1, 0, upstream.TEXT(rest));
				i++;
				continue;
			}
		}
		if ('children' in node && Array.isArray(node.children)) {
			normalizeLocalMentions(node.children as upstream.MfmNode[]);
		}
	}
}

export function parse(input: string, opts?: Parameters<typeof upstream.parse>[1]): upstream.MfmNode[] {
	const nodes = upstream.parse(input, opts);
	// mfm-js 0.24以降はremote account用にusernameの`.`を許容するが、v12のlocal usernameは`\w+`のみ。
	// hostを持たないmentionの`.`以降は本文へ戻し、クライアント側のv12記法と通知抽出を一致させる。
	normalizeLocalMentions(nodes);
	return nodes;
}
