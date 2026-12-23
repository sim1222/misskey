import { URL } from 'node:url';
import { Inject, Injectable } from '@nestjs/common';
import { defaultTreeAdapter as treeAdapter, parseFragment, type DefaultTreeAdapterTypes as TreeAdapter } from 'parse5';
import { DI } from '@/di-symbols.js';
import type { UsersRepository } from '@/models/index.js';
import type { Config } from '@/config.js';
import type { IMentionedRemoteUsers } from '@/models/entities/Note.js';
import type * as mfm from 'mfm-js';

const urlRegex = /^https?:\/\/[\w\/:%#@$&?!()\[\]~.,=+\-]+/;
const urlRegexFull = /^https?:\/\/[\w\/:%#@$&?!()\[\]~.,=+\-]+$/;

const textEscapeMap: Record<string, string> = {
	'&': '&amp;',
	'\u00A0': '&nbsp;',
	'<': '&lt;',
	'>': '&gt;',
};
const attrEscapeMap: Record<string, string> = {
	'&': '&amp;',
	'\u00A0': '&nbsp;',
	'"': '&quot;',
	'<': '&lt;',
	'>': '&gt;',
};

function escapeText(value: string): string {
	return value.replace(/[&\u00A0<>]/g, ch => textEscapeMap[ch]);
}

function escapeAttr(value: string): string {
	return value.replace(/[&\u00A0"<>]/g, ch => attrEscapeMap[ch]);
}

@Injectable()
export class MfmService {
	constructor(
		@Inject(DI.config)
		private config: Config,
	) {
	}

	public fromHtml(html: string, hashtagNames?: string[]): string {
		// some AP servers like Pixelfed use br tags as well as newlines
		html = html.replace(/<br\s?\/?>\r?\n/gi, '\n');
	
		const dom = parseFragment(html);
	
		let text = '';
	
		for (const n of dom.childNodes) {
			analyze(n);
		}
	
		return text.trim();
	
		function getText(node: TreeAdapter.Node): string {
			if (treeAdapter.isTextNode(node)) return node.value;
			if (!treeAdapter.isElementNode(node)) return '';
			if (node.nodeName === 'br') return '\n';
	
			if (node.childNodes) {
				return node.childNodes.map(n => getText(n)).join('');
			}
	
			return '';
		}
	
		function appendChildren(childNodes: TreeAdapter.ChildNode[]): void {
			if (childNodes) {
				for (const n of childNodes) {
					analyze(n);
				}
			}
		}
	
		function analyze(node: TreeAdapter.Node) {
			if (treeAdapter.isTextNode(node)) {
				text += node.value;
				return;
			}
	
			// Skip comment or document type node
			if (!treeAdapter.isElementNode(node)) return;
	
			switch (node.nodeName) {
				case 'br': {
					text += '\n';
					break;
				}
	
				case 'a':
				{
					const txt = getText(node);
					const rel = node.attrs.find(x => x.name === 'rel');
					const href = node.attrs.find(x => x.name === 'href');
	
					// ハッシュタグ
					if (hashtagNames && href && hashtagNames.map(x => x.toLowerCase()).includes(txt.toLowerCase())) {
						text += txt;
					// メンション
					} else if (txt.startsWith('@') && !(rel && rel.value.match(/^me /))) {
						const part = txt.split('@');
	
						if (part.length === 2 && href) {
							//#region ホスト名部分が省略されているので復元する
							const acct = `${txt}@${(new URL(href.value)).hostname}`;
							text += acct;
							//#endregion
						} else if (part.length === 3) {
							text += txt;
						}
					// その他
					} else {
						const generateLink = () => {
							if (!href && !txt) {
								return '';
							}
							if (!href) {
								return txt;
							}
							if (!txt || txt === href.value) {	// #6383: Missing text node
								if (href.value.match(urlRegexFull)) {
									return href.value;
								} else {
									return `<${href.value}>`;
								}
							}
							if (href.value.match(urlRegex) && !href.value.match(urlRegexFull)) {
								return `[${txt}](<${href.value}>)`;	// #6846
							} else {
								return `[${txt}](${href.value})`;
							}
						};
	
						text += generateLink();
					}
					break;
				}
	
				case 'h1':
				{
					text += '【';
					appendChildren(node.childNodes);
					text += '】\n';
					break;
				}
	
				case 'b':
				case 'strong':
				{
					text += '**';
					appendChildren(node.childNodes);
					text += '**';
					break;
				}
	
				case 'small':
				{
					text += '<small>';
					appendChildren(node.childNodes);
					text += '</small>';
					break;
				}
	
				case 's':
				case 'del':
				{
					text += '~~';
					appendChildren(node.childNodes);
					text += '~~';
					break;
				}
	
				case 'i':
				case 'em':
				{
					text += '<i>';
					appendChildren(node.childNodes);
					text += '</i>';
					break;
				}
	
				// block code (<pre><code>)
				case 'pre': {
					if (node.childNodes.length === 1 && node.childNodes[0].nodeName === 'code') {
						text += '\n```\n';
						text += getText(node.childNodes[0]);
						text += '\n```\n';
					} else {
						appendChildren(node.childNodes);
					}
					break;
				}
	
				// inline code (<code>)
				case 'code': {
					text += '`';
					appendChildren(node.childNodes);
					text += '`';
					break;
				}
	
				case 'blockquote': {
					const t = getText(node);
					if (t) {
						text += '\n> ';
						text += t.split('\n').join('\n> ');
					}
					break;
				}
	
				case 'p':
				case 'h2':
				case 'h3':
				case 'h4':
				case 'h5':
				case 'h6':
				{
					text += '\n\n';
					appendChildren(node.childNodes);
					break;
				}
	
				// other block elements
				case 'div':
				case 'header':
				case 'footer':
				case 'article':
				case 'li':
				case 'dt':
				case 'dd':
				{
					text += '\n';
					appendChildren(node.childNodes);
					break;
				}
	
				default:	// includes inline elements
				{
					appendChildren(node.childNodes);
					break;
				}
			}
		}
	}

	public toHtml(nodes: mfm.MfmNode[] | null, mentionedRemoteUsers: IMentionedRemoteUsers = []) {
		if (nodes == null) {
			return null;
		}

		const baseUrl = this.config.url;

		function renderNodes(children: mfm.MfmNode[]): string {
			let out = '';
			for (const child of children) {
				out += (handlers as any)[child.type](child);
			}
			return out;
		}

		const handlers: { [K in mfm.MfmNode['type']]: (node: mfm.NodeType<K>) => string } = {
			bold: (node) => `<b>${renderNodes(node.children)}</b>`,

			small: (node) => `<small>${renderNodes(node.children)}</small>`,

			strike: (node) => `<del>${renderNodes(node.children)}</del>`,

			italic: (node) => `<i>${renderNodes(node.children)}</i>`,

			fn: (node) => `<i>${renderNodes(node.children)}</i>`,

			blockCode: (node) => `<pre><code>${escapeText(node.props.code)}</code></pre>`,

			center: (node) => `<div>${renderNodes(node.children)}</div>`,

			emojiCode: (node) => `\u200B:${escapeText(node.props.name)}:\u200B`,

			unicodeEmoji: (node) => escapeText(node.props.emoji),

			hashtag: (node) => {
				const href = escapeAttr(`${baseUrl}/tags/${node.props.hashtag}`);
				const text = escapeText(`#${node.props.hashtag}`);
				return `<a href="${href}" rel="tag">${text}</a>`;
			},

			inlineCode: (node) => `<code>${escapeText(node.props.code)}</code>`,

			mathInline: (node) => `<code>${escapeText(node.props.formula)}</code>`,

			mathBlock: (node) => `<code>${escapeText(node.props.formula)}</code>`,

			link: (node) => `<a href="${escapeAttr(node.props.url)}">${renderNodes(node.children)}</a>`,

			mention: (node) => {
				const { username, host, acct } = node.props;
				const remoteUserInfo = mentionedRemoteUsers.find(remoteUser => remoteUser.username === username && remoteUser.host === host);
				const href = remoteUserInfo ? (remoteUserInfo.url ? remoteUserInfo.url : remoteUserInfo.uri) : `${baseUrl}/${acct}`;
				return `<a href="${escapeAttr(href)}" class="u-url mention">${escapeText(acct)}</a>`;
			},

			quote: (node) => `<blockquote>${renderNodes(node.children)}</blockquote>`,

			text: (node) => `<span>${node.props.text.split(/\r\n|\r|\n/).map(escapeText).join('<br>')}</span>`,

			url: (node) => {
				const url = node.props.url;
				return `<a href="${escapeAttr(url)}">${escapeText(url)}</a>`;
			},

			search: (node) => {
				const href = escapeAttr(`https://www.google.com/search?q=${node.props.query}`);
				return `<a href="${href}">${escapeText(node.props.content)}</a>`;
			},

			plain: (node) => `<span>${renderNodes(node.children)}</span>`,
		};

		return `<p>${renderNodes(nodes)}</p>`;
	}	
}
