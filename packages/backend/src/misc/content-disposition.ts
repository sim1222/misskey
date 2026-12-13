import { basename } from 'node:path';
import { create } from 'content-disposition';

export function contentDisposition(type: 'inline' | 'attachment', filename: string): string {
	const fallback = filename.replace(/[^\w.-]/g, '_');
	if (!fallback) return `${type}; filename*=UTF-8''`;
	// v12 always quotes the ASCII filename, including simple tokens.
	return create(basename(filename), { type, fallback }).replace(/; filename=([\w.-]+)/, '; filename="$1"');
}
