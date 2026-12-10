import { createHash, sign } from 'node:crypto';

/**
 * Signs a request with a draft-cavage HTTP signature, without the signature
 * library the application verifies with, so that replacing that library is
 * seen on one side only.
 *
 * Each name in `headers` (the signed list, in order) that `request.headers`
 * lacks is generated: `host` from the URL, `date` and `x-date` from `now`
 * shifted by `dateOffsetSec`, `digest` as the SHA-256 of the body (empty
 * without one). `(request-target)` is the lower-case method and the path with
 * the query. `(created)` defaults to `now` in seconds; `(expires)` needs
 * `expires`. `created` and `expires`, when given or defaulted, are added to the
 * Signature header as numbers.
 *
 * `algorithm` is only the label in the Signature header (omitted when
 * undefined); the signature is always RSASSA-PKCS1-v1_5 with SHA-256, so
 * `privateKey` must be an RSA key. Nothing else is checked, so that invalid
 * combinations can be produced on purpose.
 *
 * @param {{ method: string, url: string | URL, headers?: Record<string, string>, body?: string | Buffer }} request
 * @param {{ keyId: string, privateKey: string | import('node:crypto').KeyObject, algorithm?: string, headers?: string[], created?: number, expires?: number, dateOffsetSec?: number, now?: number | Date }} options
 *   `headers` defaults to `(request-target) host date`, plus `digest` when there is a body;
 *   `now` is in milliseconds since the epoch (or a Date) and defaults to the current time.
 * @returns {{ headers: Record<string, string>, signingString: string, signature: string }}
 *   `headers` are the request's headers (lower-case names), the generated ones and
 *   `signature` (the Signature header's value); `signature` is the base64 signature.
 */
export function signRequest({ method, url, headers = {}, body }, { keyId, privateKey, algorithm, headers: names, created, expires, dateOffsetSec = 0, now = Date.now() }) {
	const target = new URL(url);
	const signed = names ?? ['(request-target)', 'host', 'date', ...(body === undefined ? [] : ['digest'])];
	const clock = Number(now);
	const values = Object.fromEntries(Object.entries(headers).map(([name, value]) => [name.toLowerCase(), String(value)]));
	const shiftedDate = () => new Date(clock + dateOffsetSec * 1000).toUTCString();
	const generated = {
		host: () => target.host,
		date: shiftedDate,
		'x-date': shiftedDate,
		digest: () => `SHA-256=${createHash('sha256').update(body ?? '').digest('base64')}`,
	};
	const lower = signed.map(name => name.toLowerCase());
	for (const name of lower) {
		if (values[name] === undefined && Object.hasOwn(generated, name)) values[name] = generated[name]();
	}
	const createdValue = created ?? (lower.includes('(created)') ? Math.floor(clock / 1000) : undefined);
	if (lower.includes('(expires)') && expires === undefined) throw new TypeError('(expires) is signed but expires is not given');
	const signingString = lower.map(name => {
		if (name === '(request-target)') return `(request-target): ${method.toLowerCase()} ${target.pathname}${target.search}`;
		if (name === '(created)') return `(created): ${createdValue}`;
		if (name === '(expires)') return `(expires): ${expires}`;
		if (values[name] === undefined) throw new TypeError(`Signed header ${name} has no value`);
		return `${name}: ${values[name]}`;
	}).join('\n');
	const signature = sign('sha256', Buffer.from(signingString), privateKey).toString('base64');
	const parameters = [
		`keyId="${keyId}"`,
		...(algorithm === undefined ? [] : [`algorithm="${algorithm}"`]),
		...(createdValue === undefined ? [] : [`created=${createdValue}`]),
		...(expires === undefined ? [] : [`expires=${expires}`]),
		`headers="${signed.join(' ')}"`,
		`signature="${signature}"`,
	];
	return { headers: { ...values, signature: parameters.join(',') }, signingString, signature };
}
