import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const script = fileURLToPath(new URL('./mfm-reading-time.mjs', import.meta.url));
const seconds = 60;

// The time to read a text must grow with its length, whatever its marks are.
const groups = [{
	name: 'marks',
	starts: ['', '['.repeat(14), '<i>'.repeat(16), '~~$[x '.repeat(9), '<b><s>'.repeat(9)],
	texts: [
		// a mark that is never closed, alone and in a label
		'[', '?[a', '[\\(', '[<plain>', '[`´', '[**', '[$[x ', '[~~', '[😀', '[@a ', '[#a ', '[ :a', '[<http://a', '[](http://', '\\(', '`', '`´', '<plain>', '<http://a',
		'\n<center>[', '\n<center>\\(', '\n<center>a</center>b', '\n\\[a', '\n```\na', '\n```\na[', '> [\\(\n', '> > \\[\n',
		// marks that close another one at some depths only
		'].:a$[x **[**', ',~~\\[**', ' >[***~~<center>)', ':a**[.a <plain>~~', '\\[<plain>´**~~', '~~** </i> <http://?[', '@a[@a@a@a**@a~~@a', '` http://$[x http://((><http://', '\n> > <small></i>\n<center>\\[',
	].map(rest => ({ rest, end: 'a' })),
}, {
	name: 'runs of a char',
	starts: ['', '@', '@a@', 'http://', '['],
	texts: ['-', '.', ',', '_', '*', '#(', 'http://(', 'http://a('].map(rest => ({ rest, end: 'a' })),
}, {
	// Every mark ends at the same place, and what follows is read after each of them.
	name: 'marks before one long rest',
	starts: ['', '> ', '<b><i><s>'.repeat(5)],
	texts: ['[', '?[', '[a', '[<b>'].flatMap(marks => [
		['](https://', 'a'], ['](https://', 'a.'], ['](https://', '(a'], ['](https://(', 'a'], ['](https://', '.'], ['](<https://', 'a'], ['](', 'https://a'],
	].flatMap(([middle, rest]) => ['', ')'].map(end => ({ marks, middle, rest, end })))),
}];

for (const workspace of ['backend', 'client']) {
	for (const { name, starts, texts } of groups) {
		for (const start of starts) {
			test(`the time of mfm-js in the ${workspace} grows with the length of ${name} after ${JSON.stringify(start)}`, async () => {
				await promisify(execFile)(process.execPath, [script, workspace, JSON.stringify(texts.map(text => ({ start, ...text })))], { timeout: seconds * 1000, killSignal: 'SIGKILL' })
					.catch(({ killed, stdout, stderr }) => assert.fail(killed ? `not read after ${seconds} seconds: ${stdout.trim().split('\n').at(-1)}` : stderr.slice(0, 2000)));
			});
		}
	}
}
