import sanitizeHtml from 'sanitize-html';
import { fileTypeFromFile } from 'file-type';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { v4, validate, version } from 'uuid';

describe('Updated content-processing dependencies', () => {
	it('retains formatted report text while removing active HTML', () => {
		const text = sanitizeHtml('<p>Report <strong>details</strong><script>alert(1)</script><a href="javascript:alert(1)">link</a></p>');
		expect(text).toContain('<strong>details</strong>');
		expect(text).not.toContain('<script');
		expect(text).not.toContain('javascript:');
	});
	it.each([
		['plain text https://example.com/?a=1&b=2', 'plain text https://example.com/?a=1&amp;b=2'],
		['1 < 2 && 3 > 2', '1 &lt; 2 &amp;&amp; 3 &gt; 2'],
		['日本語\n2 行目', '日本語\n2 行目'],
		['<b>unclosed', '<b>unclosed</b>'],
		['<a href="https://example.com/" title="t" onclick="x()">link</a>', '<a href="https://example.com/">link</a>'],
		['<a href="mailto:a@example.com">mail</a>', '<a href="mailto:a@example.com">mail</a>'],
		['<img src="https://example.com/a.png">after', 'after'],
		['<h1>title</h1><ul><li>item</li></ul><br>', '<h1>title</h1><ul><li>item</li></ul><br />'],
		['<style>p{}</style><textarea>t</textarea><option>o</option>after', 'after'],
		['<noscript>shown</noscript>', 'shown'],
		['<option>a<noscript>b</option>c', ''],
		['<option>a<noscript>b</noscript></option>c', 'c'],
		['<div style="color:red" class="x">d</div>', '<div>d</div>'],
	])('writes the report comment %j into the mail as %j', (comment, expected) => {
		expect(sanitizeHtml(comment)).toBe(expected);
	});
	it('detects the existing drive JPEG fixture', async () => {
		expect(await fileTypeFromFile(fileURLToPath(new URL('../resources/Lenna.jpg', import.meta.url)))).toEqual({ ext: 'jpg', mime: 'image/jpeg' });
	});
	describe('file types read from the first bytes', () => {
		let directory: string;
		beforeAll(async () => { directory = await mkdtemp(join(tmpdir(), 'misskey-file-type-test-')); });
		afterAll(async () => { await rm(directory, { recursive: true, force: true }); });

		// The detected type decides whether a file is served inline or as application/octet-stream.
		it.each([
			['AIFF audio', 'FORM\0\0\0\x04AIFF', 'audio/aiff'],
			['AIFF-C audio', 'FORM\0\0\0\x04AIFC', 'audio/aiff'],
			['another IFF container', 'FORM\0\0\0\x04ILBM', 'audio/aiff'],
			['text that starts with FORM', 'FORMAT: plain text', 'audio/aiff'],
			['text that starts with a cpio number', '070701 plain text', undefined],
			['plain text', 'plain text', undefined],
			['HTML', '<!DOCTYPE html><html></html>', undefined],
			['PDF', '%PDF-1.7\n', 'application/pdf'],
			['GIF', 'GIF89a\x01\0\x01\0', 'image/gif'],
			['ZIP', 'PK\x05\x06' + '\0'.repeat(18), 'application/zip'],
			['Ogg', 'OggS' + '\0'.repeat(60), 'application/ogg'],
		])('reads %s', async (name, content, mime) => {
			const path = join(directory, 'file');
			await writeFile(path, content, 'latin1');
			expect((await fileTypeFromFile(path))?.mime).toBe(mime);
		});
	});
	it('keeps generated session and activity identifiers as UUID v4', () => {
		const id = v4();
		expect(validate(id)).toBe(true);
		expect(version(id)).toBe(4);
	});
});
