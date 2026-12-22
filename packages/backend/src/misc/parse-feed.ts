import Parser from 'rss-parser';
import rssParserUtils from 'rss-parser/lib/utils.js';
import { stripFeedTags } from '@/misc/strip-feed-tags.js';

// The parser looks this function up on every use and has no option for it.
rssParserUtils.stripHtml = stripFeedTags;

const parser = new Parser();

/** Reads an RSS or Atom document. Rejects when it is neither. */
export function parseFeed(document: string): ReturnType<typeof parser.parseString> {
	return parser.parseString(document);
}
