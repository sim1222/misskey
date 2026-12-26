// These inputs deliberately use the APIs exercised by Misskey, rather than
// snapshotting dependency internals. The expected results came from 5d53b9aa7.
import { createHash } from 'node:crypto';
import dns from 'node:dns';
import { once } from 'node:events';
import { readdir, readFile } from 'node:fs/promises';
import http from 'node:http';
import { createRequire } from 'node:module';
import net from 'node:net';
import { dirname, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { cbor as encodeCbor, coseKey } from './webauthn.mjs';

const digest = bytes => createHash('sha256').update(bytes).digest('hex');

export async function dependencyContracts(require) {
	const results = {};
	const QRCode = require('qrcode');
	results.qr = ['otpauth://totp/alice?secret=JBSWY3DPEHPK3PXP&issuer=example.test', '日本語 🙂'].map(value => {
		const code = QRCode.create(value);
		return { version: code.version, size: code.modules.size, matrix: digest(code.modules.data) };
	});
	const CIDR = require('ip-cidr');
	results.cidr = ['192.0.2.0/24', '2001:db8::/64', '::ffff:192.0.2.0/120'].map(network => {
		const cidr = new CIDR(network);
		return { network, range: cidr.toRange(), contains: ['192.0.2.0', '192.0.2.255', '192.0.3.0', '2001:db8::', '2001:db8::ffff', '2001:db9::'].map(ip => cidr.contains(ip)) };
	});
	results.ipHashPrefix = CIDR.createAddress('2001:db8:1234:5678:abcd::1').mask(64);
	results.svg = ['<svg xmlns="http://www.w3.org/2000/svg"><path d="M0 0"/></svg>', '<?xml version="1.0"?><svg/>', '<html><svg/></html>', '<p>svg</p>', '', '<!DOCTYPE svg><svg/>', '<SVG/>', '<svg/>text'].map(input => require('is-svg').default(input));
	const { JSDOM } = require('jsdom');
	const parse5 = require('parse5');
	results.html = ['<p>日本語 &amp; 🙂<br><b>bold</b>', '<table><tr><td>x', '<a href="https://example.test/?a=1&amp;b=2" rel="me">@alice</a>', '<p><div>x</div>y'].map(html => {
		const dom = new JSDOM(html);
		try { return { parsed: parse5.serialize(parse5.parseFragment(html)), html: dom.window.document.body.innerHTML, text: dom.window.document.body.textContent }; }
		finally { dom.window.close(); }
	});
	const date = require('date-fns');
	results.dates = ['2024-02-29T23:59:59Z', '2024-03-10T09:59:59Z', '2024-11-03T08:59:59Z'].map(value => {
		const parsed = date.parseISO(value);
		return { days: date.addDays(parsed, 1).toISOString(), months: date.addMonths(parsed, 1).toISOString(), distance: date.differenceInSeconds(date.addMinutes(parsed, 3), parsed) };
	});
	// The backend formats log times and export file names with these patterns (in the process time zone).
	results.formats = ['2024-02-29T23:59:59.999Z', '2024-01-05T03:04:05Z', '1999-12-31T00:00:00Z'].map(value => ['HH:mm:ss', 'yyyy-MM-dd-HH-mm-ss'].map(pattern => date.format(date.parseISO(value), pattern)));
	const { of, lastValueFrom, map, filter, toArray } = require('rxjs');
	results.observable = await lastValueFrom(of(1, 2, 3, 4).pipe(filter(value => value % 2 === 0), map(value => value * 3), toArray()));
	const { ZipArchive } = require('archiver');
	const archive = new ZipArchive({ zlib: { level: 9 }, forceLocalTime: false });
	const chunks = [];
	archive.on('data', chunk => chunks.push(chunk));
	const ended = once(archive, 'end');
	for (const [name, content] of [['notes.json', '{"text":"日本語 🙂"}\n'], ['files/添付.txt', 'attachment\n']]) {
		archive.append(content, { name, date: new Date('2024-01-02T03:04:06Z'), mode: 0o644 });
	}
	await archive.finalize();
	await ended;
	const zip = Buffer.concat(chunks);
	const entries = await require('unzipper').Open.buffer(zip);
	results.zip = { digest: digest(zip), entries: await Promise.all(entries.files.map(async file => ({ name: file.path, content: (await file.buffer()).toString() }))) };
	results.proxy = await proxyContract(require);
	// The baseline is JSON, so these contracts are compared as JSON too (mfm-js nodes may carry undefined props).
	const json = value => JSON.parse(JSON.stringify(value));
	const mfm = require('mfm-js');
	results.mfm = json(mfmContract(mfm));
	// One line per text, because the trees at the nesting limit are deep.
	results.mfmCrossing = mfmCrossingTexts.map(text => ({ text, parse: JSON.stringify(mfm.parse(text)) }));
	// The client reads notes with its own fork of mfm-js, which also knows DLsite product codes.
	const mfmClient = createRequire(new URL('../../packages/client/package.json', import.meta.url))('mfm-js');
	results.mfmClient = {
		readsLikeTheBackend: isDeepStrictEqual(mfmContract(mfmClient), mfmContract(mfm)),
		differentCrossingTexts: mfmCrossingTexts.filter(text => !isDeepStrictEqual(mfmClient.parse(text), mfm.parse(text))),
		dlSite: ['RJ123456', 'rj12345 VJ1234', '[RJ123456](https://example.com/) **RJ123456', '#RJ123456'].map(text => ({ text, parse: JSON.stringify(mfmClient.parse(text)) })),
	};
	results.re2 = json(re2Contract(require('re2')));
	// normalizeForSearch in packages/backend/src/misc/normalize-for-search.ts is `normalize('NFKC').toLowerCase()`.
	// Escapes keep inputs that NFC would rewrite (U+212B, combining marks) intact in this file.
	results.nfkc = ['ﾐｽｷｰ', '\uFF76\uFF9E\uFF77\uFF9E', 'ＭＩＳＳＫＥＹ', '\u0130stanbul', 'ISTANBUL', 'Straße', '\u1E9E', '\uFB01', '①', '㍻', '\u212B', 'ΟΔΟΣ', '\u2764\uFE0F', '\u00E9', 'e\u0301', 'ｍｉｓｓｋｅｙ＂＇']
		.map(s => ({ s, nfkc: s.normalize('NFKC'), lower: s.normalize('NFKC').toLowerCase() }));
	// extractHashtags and extractMentions select these nodes with mfm.extract.
	results.mfmExtract = json([
		'#ミスキー', '#ﾐｽｷｰ', '#tag.', '#tag!', '#a_b-c', '#123', '#(paren)', '#「括弧」', 'a#notag', '#tag#tag2', '#\u0130stanbul', '#Straße', '#emoji🍮', '#[bracket]', '**#bold**', '`#code`',
		'@user', '@user@host.example', '@user@ホスト.example', '@user@xn--eckwd4c7c.example', 'mail@example.com', '@user.', '@user_name-x', '@ユーザー', '@user @user',
	].map(text => {
		const nodes = mfm.parse(text);
		return { text, hashtags: mfm.extract(nodes, node => node.type === 'hashtag').map(node => node.props.hashtag), mentions: mfm.extract(nodes, node => node.type === 'mention').map(node => node.props) };
	}));
	results.cbor = json(await cborContract(require('cbor')));
	results.deepEmailValidator = await emailValidatorContract(require('deep-email-validator'));
	results.twemoji = await twemojiContract(require);
	return results;
}

/** A JSON description of a decoded CBOR value that keeps its JavaScript types (Buffer, Map, plain object...). */
function cborShape(value) {
	if (Buffer.isBuffer(value)) return { Buffer: value.toString('hex') };
	if (ArrayBuffer.isView(value)) return { [value.constructor.name]: Buffer.from(value.buffer, value.byteOffset, value.byteLength).toString('hex') };
	if (value instanceof Map) return { Map: [...value].map(([key, item]) => [cborShape(key), cborShape(item)]) };
	if (Array.isArray(value)) return { Array: value.map(cborShape) };
	if (value === null || value === undefined) return { [String(value)]: true };
	if (typeof value === 'object') {
		if (Object.getPrototypeOf(value) === Object.prototype) return { Object: Object.entries(value).map(([key, item]) => [key, cborShape(item)]) };
		return { [value.constructor?.name ?? 'Object']: String(value) };
	}
	if (typeof value === 'symbol') return { Symbol: value.description ?? '' };
	return { [typeof value]: typeof value === 'bigint' ? String(value) : value };
}

// i/2fa/key-done decodes the hex attestationObject, then the COSE key that follows the credential id in
// authData, with cbor.decodeFirst. The attestation formats call Buffer methods (equals, toString)
// on the byte strings and read the COSE key with Map#get, so the decoded types are part of the contract.
async function cborContract(cbor) {
	const decodeFirst = cbor.decodeFirst;
	const key = coseKey({ x: Buffer.alloc(32, 0x11), y: Buffer.alloc(32, 0x22) });
	const credentialId = Buffer.alloc(16, 0x33);
	const idLength = Buffer.alloc(2);
	idLength.writeUInt16BE(credentialId.length);
	// rpIdHash, flags (user present, attested credential data), counter, AAGUID, credential id length and id, COSE key.
	const authData = Buffer.concat([createHash('sha256').update('example.test').digest(), Buffer.from([0x41, 0, 0, 0, 0]), Buffer.alloc(16), idLength, credentialId, key]);
	const attestation = (fmt, attStmt) => encodeCbor({ fmt, attStmt, authData }).toString('hex');
	const inputs = [
		['none attestation', attestation('none', {})],
		['packed attestation', attestation('packed', { alg: -7, sig: Buffer.alloc(8, 0x44), x5c: [Buffer.alloc(8, 0x55)] })],
		['android-safetynet attestation', attestation('android-safetynet', { ver: '1', response: Buffer.from('header.payload.signature') })],
		['COSE key after the credential id', authData.subarray(55 + credentialId.length)],
		['COSE key followed by extensions', Buffer.concat([key, encodeCbor({ credProtect: 1 })])],
		['truncated COSE key', key.subarray(0, -1)],
		['indefinite-length byte string', '5f42010243030405ff'],
		['empty input', ''],
	];
	const outcomes = [];
	for (const [name, input] of inputs) {
		const outcome = await decodeFirst(input).then(value => ({ decoded: cborShape(value), error: null }), error => ({ decoded: null, error: error?.constructor?.name ?? null }));
		outcomes.push({ name, input: typeof input === 'string' ? 'hex' : 'Buffer', ...outcome });
	}
	return outcomes;
}

// EmailService.validateEmailForAccount passes these options, except that it also looks up MX records, and reads
// only `valid` and `reason`. With MX lookups off the validator must make no DNS query; resolveMx calls are counted.
async function emailValidatorContract({ validate }) {
	const emails = [
		'alice@example.com', 'alice+tag@mail.example.co.jp', 'ユーザー@例え.テスト', ' alice@example.com ',
		'', '   ', 'alice', 'alice@localhost', 'alice@', '@example.com', 'alice@@example.com', 'a@b@example.com',
		'alice@mailinator.com', 'alice@yopmail.com', 'alice@MAILINATOR.COM', 'alice@sub.mailinator.com', 'alice@mailinator.com ',
		'a@b@mailinator.com', 'a@mailinator.com@example.com',
	];
	let mxLookups = 0;
	const owners = [dns, dns.promises];
	const originals = owners.map(owner => owner.resolveMx);
	for (const owner of owners) owner.resolveMx = () => { mxLookups++; throw new Error('Dependency contracts make no DNS queries'); };
	try {
		const results = [];
		for (const email of emails) {
			const result = await validate({ email, validateRegex: true, validateMx: false, validateTypo: false, validateDisposable: true, validateSMTP: false });
			results.push({ email, valid: result.valid, reason: result.reason ?? null });
		}
		return { results, mxLookups };
	} finally {
		owners.forEach((owner, index) => { owner.resolveMx = originals[index]; });
	}
}

/** Count, other entries and a digest of the SVG files (sorted names, each with its content digest); null when absent. */
async function svgDirectory(directory) {
	let entries;
	try {
		entries = await readdir(directory, { withFileTypes: true });
	} catch (error) {
		if (error.code === 'ENOENT') return null;
		throw error;
	}
	const isSvg = entry => entry.isFile() && entry.name.endsWith('.svg');
	const names = entries.filter(isSvg).map(entry => entry.name).sort();
	const hash = createHash('sha256');
	for (const name of names) hash.update(`${name}\0${digest(await readFile(join(directory, name)))}\n`);
	return { files: names.length, other: entries.filter(entry => !isSvg(entry)).map(entry => entry.name).sort(), sha256: hash.digest('hex') };
}

// The backend serves /twemoji/<name>.svg and renders /twemoji-badge from its own @discordapp/twemoji/dist/svg;
// the client declares another version of the same package.
async function twemojiContract(require) {
	const sides = { backend: require, client: createRequire(new URL('../../packages/client/package.json', import.meta.url)) };
	const result = {};
	for (const [side, requireFrom] of Object.entries(sides)) {
		const workspace = requireFrom('./package.json');
		const manifest = requireFrom.resolve('@discordapp/twemoji/package.json');
		result[side] = {
			declared: { ...workspace.devDependencies, ...workspace.dependencies }['@discordapp/twemoji'] ?? null,
			installed: JSON.parse(await readFile(manifest, 'utf8')).version,
			svg: await svgDirectory(join(dirname(manifest), 'dist/svg')),
		};
	}
	return result;
}

// Syntax that crosses another one, is not closed, or is closed somewhere else at the nesting limit, and links without a host.
const mfmCrossingTexts = [
	'[[a] [b](https://example.com/)', '[@a [@a](https://example.com/) @a', '[**a](https://example.com/)**', '**a ~~b** c~~',
	'<b>a <i>b\nc', '<b>a <i>b</b> c <i>d</i>', '$[x2 a $[x3 b] c', '<b>a <plain></b></plain> b</b>',
	'<center>a</center>b\n<center>c</center>', '<center><plain></center></plain></center>', '```a\nb\n```c\n```d\ne\n```',
	'\\[a\\]b\n\\[c\\]', '\\(a\n\\(b\\)', '`a´ `b`', '<plain>a\n<plain>b</plain>',
	'<https://example.com/a <https://example.com/b>', '<https://example.com/a\n<https://example.com/b>', '[<https://example.com/a <https://example.com/b>](https://example.com/c)',
	'> [a **b\n\n[c](https://example.com/) **d**', '> **a\n> > **a\n\n**a**',
	'a@b 1#c Z*d* _e_f_', 'あ@b é#c ſ*d* -_e_', '@a-- @-a- @-- @a@b.c.- @a@.- @a-@b', 'https://example.com/c.,., https://., https://example.com/a..b.',
	'[[[a](https://example.com/b [[c](https://example.com/b) d', '?[a [[b](https://example.com/(c', '[[a](https://example.com/b.) [<b>[a](https://example.com/b</b>',
	'[a](https://.) ?[**b**](http://.,) [c](https://...', '<b>[a](https://...)</b> [b](https://.) [c](https://example.com/)', '[[a](https://.) b](https://example.com/)',
	...[17, 18, 19, 20].flatMap(depth => ['<b><i><s></i></s></b>', '[<b><i>a</i></b>](https://example.com/)', '[**a [~~b** c~~](https://example.com/)', '#a(b(c)) https://example.com/(a(b))']
		.map(text => '<small>'.repeat(depth) + text + '</small>'.repeat(depth))),
];

// mfm-js parses note text, CWs, poll choices and profile descriptions with `parse`, display names with
// `parseSimple`, and re-serializes parsed text with `toString` when it rewrites cat speech.
function mfmContract(mfm) {
	const texts = [
		'', 'foo\nbar\nbaz', 'foo\r\nbar\rbaz',
		'**b**', '__b__', '<b>b</b>', '<small>s</small>', '~~s~~', '<s>s</s>', '<i>i</i>', '*i*',
		'$[x2 big]', '$[spin.speed=2s spin]', "```js\nconst a = '<b>';\n```", '<center>c</center>',
		':wm_emoji:', '🍮', '\u{1F468}\u200D\u{1F469}\u200D\u{1F467}', '#misskey', '#ミスキー', '`<i>`', '\\(x^2\\)', '\\[x^2\\]',
		'[label](https://example.com/a?b=c&d=e)', '?[silent](https://example.com/)', 'https://example.com/\u00E4?q=1#f', '<https://example.com/(paren)>',
		'@alice', '@alice@misskey.example', '@bob@remote.example', '@carol@other.example',
		'> q1\n> q2', 'misskey 検索', 'misskey [Search]', '<plain>**x** #y</plain>', '<script>&"\'</script>', '**~~<i>x</i>~~**',
		'text\n\nRE: https://misskey.example/notes/9abc',
		'**b** <small>s</small> ~~s~~ <i>i</i> $[x2 big] :wm_emoji: 🍮 #misskey `c` \\(x\\) [l](https://example.com/) https://example.com/ @alice @bob@remote.example <plain>*p*</plain>',
		// Nesting beyond the parser's limit, and an unclosed function.
		'**'.repeat(25) + 'x' + '**'.repeat(25), '$[x2 unclosed',
	];
	return {
		parse: texts.map(text => ({ text, parse: mfm.parse(text), toString: mfm.toString(mfm.parse(text)) })),
		parseSimple: ['Alice :wm_emoji: 🍮', '**not bold** @mention #tag', ''].map(text => ({ text, parseSimple: mfm.parseSimple(text) })),
	};
}

// Word mutes and i/update compile `/body/flags` strings with `new RE2(body, flags)`. The first patterns
// would compile if RE2 were replaced by RegExp. Error messages vary between versions and are not recorded.
function re2Contract(RE2) {
	const patterns = [
		{ source: '(?=a)a', samples: ['a'] },
		{ source: 'a(?!b)', samples: ['ab', 'ac'] },
		{ source: '(?<=a)b', samples: ['ab'] },
		{ source: '(a)\\1', samples: ['aa'] },
		{ source: '(?>a)', samples: ['a'] },
		{ source: 'ミス+キー', flags: 'i', samples: ['ミスキー', 'ミススキー', 'ミキー', 'みすきー'] },
		{ source: 'mxsecret\\d+', samples: ['mxsecret7', 'MXSECRET7'] },
		{ source: 'mxsecret\\d+', flags: 'i', samples: ['mxsecret7', 'MXSECRET7'] },
		...['', 's', 'm'].map(flags => ({ source: '^a.b$', flags, samples: ['a\nb', 'x\na\nb'] })),
		{ source: 'ｍｉｓｓｋｅｙ', flags: 'i', samples: ['ＭＩＳＳＫＥＹ', 'misskey'] },
		{ source: 'ß', flags: 'i', samples: ['\u1E9E', 'SS'] },
		{ source: '\u0130', flags: 'i', samples: ['i', 'I', 'i\u0307'] },
		{ source: '\\p{Han}+', flags: 'u', samples: ['漢字', 'kana'] },
		{ source: '\\w+', samples: ['日本', 'abc'] },
		{ source: '.', samples: ['🍮'] },
		{ source: '(?P<n>a)', samples: ['a'] },
		{ source: '(?<n>a)', samples: ['a'] },
		// i/update accepts `/a/ ` and passes ' ' as the flags.
		...['g', 'y', 'd', 'u', 'x', 'ii', ' '].map(flags => ({ source: 'a', flags, samples: ['a', 'ba'] })),
	];
	return {
		isRegExp: new RE2('a') instanceof RegExp,
		ctor: RE2.name,
		patterns: patterns.map(({ source, flags = '', samples }) => {
			let compiled;
			try {
				compiled = new RE2(source, flags);
			} catch (error) {
				return { source, flags, ok: false, error: error?.constructor.name ?? null, compiledFlags: null, tests: null, matches: null };
			}
			// A fresh instance per sample, as checkWordMute does, so `g` and `y` keep no lastIndex between samples.
			return {
				source, flags, ok: true, error: null, compiledFlags: compiled.flags,
				tests: samples.map(sample => new RE2(source, flags).test(sample)),
				matches: samples.map(sample => new RE2(source, flags).exec(sample)?.[0] ?? null),
			};
		}),
	};
}

async function proxyContract(require) {
	const sockets = new Set();
	const track = socket => { sockets.add(socket); socket.once('close', () => sockets.delete(socket)); };
	const target = http.createServer((request, response) => {
		response.writeHead(201, { 'content-type': 'text/plain; charset=utf-8' });
		response.end(`${request.method} ${request.url} ${request.headers['x-fixture']} 日本語`);
	});
	const routes = [];
	const proxy = http.createServer();
	proxy.on('connect', (request, downstream, head) => {
		track(downstream);
		const [host, port] = request.url.split(':');
		routes.push(host === '127.0.0.1' && Number(port) === target.address().port);
		// This fixture may only connect to its own loopback target.
		if (!routes.at(-1)) { downstream.destroy(); return; }
		const upstream = net.connect(Number(port), host);
		track(upstream);
		upstream.on('error', () => downstream.destroy());
		downstream.on('error', () => upstream.destroy());
		upstream.once('connect', () => { downstream.write('HTTP/1.1 200 Connection Established\r\n\r\n'); upstream.write(head); downstream.pipe(upstream).pipe(downstream); });
	});
	let agent;
	try {
		target.listen(0, '127.0.0.1'); await once(target, 'listening');
		proxy.listen(0, '127.0.0.1'); await once(proxy, 'listening');
		agent = new (require('hpagent').HttpProxyAgent)({ keepAlive: true, proxy: `http://127.0.0.1:${proxy.address().port}` });
		const response = await new Promise((resolve, reject) => {
			const request = http.get(`http://127.0.0.1:${target.address().port}/attachment?q=a%20b`, { agent, headers: { 'x-fixture': 'contract' } }, resolve);
			request.on('error', reject);
			request.setTimeout(5000, () => request.destroy(new Error('Proxy contract timed out')));
		});
		const chunks = [];
		for await (const chunk of response) chunks.push(chunk);
		return { status: response.statusCode, contentType: response.headers['content-type'], body: Buffer.concat(chunks).toString(), routes };
	} finally {
		agent?.destroy();
		for (const socket of sockets) socket.destroy();
		await Promise.all([target, proxy].map(server => new Promise((resolve, reject) => {
			if (!server.listening) return resolve();
			server.close(error => error ? reject(error) : resolve());
		})));
	}
}
