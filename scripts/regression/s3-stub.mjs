import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { startLoopback } from './loopback-server.mjs';

/** Request headers recorded with their value; content-length is recorded only as present. */
const valueHeaders = ['cache-control', 'content-disposition', 'content-type', 'expect'];
/** Connection-level headers left out of `headerNames`. */
const transportHeaders = ['connection', 'keep-alive', 'transfer-encoding'];
const uuid = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g;
// Requests on one key are described in the order of an object's life; parts by partNumber.
const lifecycle = { PutObject: 0, CreateMultipartUpload: 0, UploadPart: 1, CompleteMultipartUpload: 2, AbortMultipartUpload: 3, DeleteObject: 4, Unsupported: 5 };
const namespace = 'http://s3.amazonaws.com/doc/2006-03-01/';
const internalError = 'We encountered an internal error. Please try again.';

const md5 = bytes => createHash('md5').update(bytes).digest('hex');
const compare = (a, b) => a < b ? -1 : a > b ? 1 : 0;
const entities = { '&': 'amp', '<': 'lt', '>': 'gt', '"': 'quot', "'": 'apos' };
const escapeXml = text => text.replace(/[&<>"']/g, character => `&${entities[character]};`);
const unescapeXml = text => text.replace(/&(amp|lt|gt|quot|apos);/g, (_, name) => Object.keys(entities).find(character => entities[character] === name));
const unquote = etag => etag.replace(/^"|"$/g, '');
const xml = (status, body) => ({ status, type: 'application/xml', body: `<?xml version="1.0" encoding="UTF-8"?>\n${body}` });
const s3Error = (status, code, message) => xml(status, `<Error><Code>${code}</Code><Message>${escapeXml(message)}</Message><RequestId>s3-stub</RequestId></Error>`);

/** The shape of an object key: every UUID in it replaced by `<uuid>`. */
export function keyShape(key) {
	return key == null ? null : key.replace(uuid, '<uuid>');
}

function operationOf(method, query, key) {
	if (!key) return 'Unsupported';
	const upload = query.has('uploadId');
	const part = query.has('partNumber');
	if (method === 'PUT') return upload && part ? 'UploadPart' : !upload && !part ? 'PutObject' : 'Unsupported';
	if (method === 'POST') return query.has('uploads') ? 'CreateMultipartUpload' : upload ? 'CompleteMultipartUpload' : 'Unsupported';
	if (method === 'DELETE') return upload ? 'AbortMultipartUpload' : 'DeleteObject';
	return 'Unsupported';
}

function payloadHashKind(value) {
	if (value === undefined) return 'none';
	if (value === 'UNSIGNED-PAYLOAD' || value.startsWith('STREAMING-')) return value;
	return /^[0-9a-f]{64}$/.test(value) ? 'hex' : 'other';
}

/** Algorithm, credential scope (region, service) and signed header names; never the key id, date or signature. */
function authScope(authorization) {
	if (authorization === undefined) return null;
	const credential = /Credential=([^,\s]+)/.exec(authorization)?.[1].split('/') ?? [];
	return {
		algorithm: authorization.split(' ', 1)[0],
		region: credential[2] ?? null,
		service: credential[3] ?? null,
		signedHeaders: /SignedHeaders=([^,\s]+)/.exec(authorization)?.[1].split(';') ?? [],
	};
}

/**
 * Logged stub requests in a form that does not change between runs, sorted by
 * aliased key, then by an object's lifecycle (put or multipart create, parts
 * by partNumber, complete, abort, delete), so that concurrent requests compare
 * equal. Each record has the operation, method, path (with the key passed
 * through `alias`, any UUID left in it as `<uuid>` and the upload id as
 * `<upload-id>`), status, the values of a few headers, the sorted header
 * names, what the request says about payload integrity, ACL and checksums,
 * and the Authorization scope. A completed multipart upload adds its parts'
 * sizes. For a request that carries or completes an object, `digest(entry)`
 * adds the object's `md5` and `inspect(bytes, entry)` adds `content`.
 * Neither x-amz-date nor any part of a signature is recorded.
 * @param {object[]} entries entries of the stub's `requests`
 * @param {{ alias?: (key: string) => string, digest?: (entry: object) => boolean, inspect?: (bytes: Buffer, entry: object) => unknown }} [options]
 */
export function describeS3Requests(entries, { alias = key => key, digest = () => false, inspect } = {}) {
	return entries.map(entry => {
		const { headers } = entry;
		const key = `/${entry.bucket}/${keyShape(alias(entry.key))}`;
		const record = {
			operation: entry.operation,
			method: entry.method,
			path: `${key}${entry.search.replace(/([?&]uploadId=)[^&]*/, '$1<upload-id>')}`,
			status: entry.status,
			headers: Object.fromEntries([
				...valueHeaders.filter(name => headers[name] !== undefined).map(name => [name, headers[name]]),
				...(headers['content-length'] !== undefined ? [['content-length', '<present>']] : []),
			]),
			headerNames: Object.keys(headers).filter(name => !transportHeaders.includes(name)).sort(),
			hasContentMd5: headers['content-md5'] !== undefined,
			amzContentSha256Kind: payloadHashKind(headers['x-amz-content-sha256']),
			hasAmzAcl: headers['x-amz-acl'] !== undefined,
			amzChecksums: Object.keys(headers).filter(name => name.startsWith('x-amz-checksum-')).sort(),
			authScope: authScope(headers.authorization),
		};
		if (entry.parts) record.multipartParts = entry.parts;
		if (entry.content && digest(entry)) record.md5 = md5(entry.content);
		if (entry.content && inspect) {
			const content = inspect(entry.content, entry);
			if (content !== undefined) record.content = content;
		}
		return { key, entry, record };
	}).sort((a, b) => compare(a.key, b.key)
		|| lifecycle[a.entry.operation] - lifecycle[b.entry.operation]
		|| (a.entry.partNumber ?? 0) - (b.entry.partNumber ?? 0)).map(({ record }) => record);
}

/**
 * Starts a path-style S3 endpoint on 127.0.0.1 (HTTPS with `tls`, e.g. from
 * tls-fixture.mjs) that stands in for an object storage: PutObject, multipart
 * upload (create, parts, complete, abort) and DeleteObject on
 * `/<bucket>/<key>`, in any bucket, without checking signatures. Other
 * requests get 501. `fail()` answers every request with 500 InternalError
 * until `fail(false)`.
 *
 * `host` (`127.0.0.1:<port>`) is the endpoint to configure. `requests` logs
 * every request in arrival order as `{ operation, method, bucket, key, search,
 * uploadId, partNumber, headers, body, status, content, parts }`, where
 * `content` is the object a PutObject carries (even when it failed) or a
 * multipart upload assembled, and `parts` the assembled parts' sizes; describe
 * them with `describe()`. `objects` maps `<bucket>/<key>` to the stored
 * `{ body, contentType }`. `avoid` is passed to startLoopback.
 * @param {{ tls?: { key: string | Buffer, cert: string | Buffer }, avoid?: string[] }} [options]
 */
export async function startS3Stub({ tls, avoid = [] } = {}) {
	const requests = [];
	const objects = new Map();
	const uploads = new Map();
	let uploadCount = 0;
	let failing = false;
	const loopback = await startLoopback({ tls, avoid, headers: [] });

	const multipart = entry => {
		const upload = uploads.get(entry.uploadId);
		return upload && upload.bucket === entry.bucket && upload.key === entry.key ? upload : null;
	};
	const store = (entry, body, contentType) => objects.set(`${entry.bucket}/${entry.key}`, { body, contentType: contentType ?? null });
	const respond = (entry, body) => {
		const noSuchUpload = () => s3Error(404, 'NoSuchUpload', 'The specified upload does not exist.');
		switch (entry.operation) {
			case 'PutObject':
				store(entry, body, entry.headers['content-type']);
				return { status: 200, headers: { etag: `"${md5(body)}"` } };
			case 'CreateMultipartUpload': {
				const uploadId = `upload-${++uploadCount}`;
				uploads.set(uploadId, { bucket: entry.bucket, key: entry.key, contentType: entry.headers['content-type'], parts: new Map() });
				return xml(200, `<InitiateMultipartUploadResult xmlns="${namespace}"><Bucket>${escapeXml(entry.bucket)}</Bucket><Key>${escapeXml(entry.key)}</Key><UploadId>${uploadId}</UploadId></InitiateMultipartUploadResult>`);
			}
			case 'UploadPart': {
				const upload = multipart(entry);
				if (!upload) return noSuchUpload();
				if (!Number.isInteger(entry.partNumber) || entry.partNumber < 1 || entry.partNumber > 10000) return s3Error(400, 'InvalidArgument', 'Part number must be an integer between 1 and 10000, inclusive.');
				const etag = `"${md5(body)}"`;
				upload.parts.set(entry.partNumber, { body, etag });
				return { status: 200, headers: { etag } };
			}
			case 'CompleteMultipartUpload': {
				const upload = multipart(entry);
				if (!upload) return noSuchUpload();
				const listed = [...body.toString('utf8').matchAll(/<Part>([\s\S]*?)<\/Part>/g)].map(([, part]) => ({
					partNumber: Number(/<PartNumber>\s*(\d+)\s*<\/PartNumber>/.exec(part)?.[1]),
					etag: unquote(unescapeXml(/<ETag>([^<]*)<\/ETag>/.exec(part)?.[1] ?? '')),
				}));
				if (!listed.length || listed.some((part, index) => index > 0 && part.partNumber <= listed[index - 1].partNumber)) {
					return s3Error(400, 'InvalidPartOrder', 'The list of parts was not in ascending order. Parts must be ordered by part number.');
				}
				if (listed.some(part => unquote(upload.parts.get(part.partNumber)?.etag ?? '') !== part.etag)) {
					return s3Error(400, 'InvalidPart', 'One or more of the specified parts could not be found.');
				}
				const parts = listed.map(part => upload.parts.get(part.partNumber).body);
				entry.content = Buffer.concat(parts);
				entry.parts = listed.map((part, index) => ({ partNumber: part.partNumber, size: parts[index].length }));
				uploads.delete(entry.uploadId);
				store(entry, entry.content, upload.contentType);
				const location = `${loopback.origin}/${entry.bucket}/${entry.key}`;
				return xml(200, `<CompleteMultipartUploadResult xmlns="${namespace}"><Location>${escapeXml(location)}</Location><Bucket>${escapeXml(entry.bucket)}</Bucket><Key>${escapeXml(entry.key)}</Key><ETag>"${md5(entry.content)}-${parts.length}"</ETag></CompleteMultipartUploadResult>`);
			}
			case 'AbortMultipartUpload':
				if (!multipart(entry)) return noSuchUpload();
				uploads.delete(entry.uploadId);
				return { status: 204 };
			case 'DeleteObject':
				objects.delete(`${entry.bucket}/${entry.key}`);
				return { status: 204 };
			default:
				return s3Error(501, 'NotImplemented', 'The S3 stub does not implement this request.');
		}
	};

	loopback.route('*', /^\//, ({ method, path, rawBody, allHeaders }) => {
		const url = new URL(path, 'https://s3-stub.invalid');
		const [, bucket = '', ...segments] = url.pathname.split('/');
		let key;
		try { key = segments.map(decodeURIComponent).join('/'); } catch { key = ''; }
		const query = url.searchParams;
		const operation = operationOf(method, query, key);
		const entry = {
			operation, method, bucket, key, search: url.search,
			uploadId: query.get('uploadId'),
			partNumber: query.has('partNumber') ? Number(query.get('partNumber')) : null,
			headers: { ...allHeaders },
			body: rawBody,
			status: null,
			content: operation === 'PutObject' ? rawBody : null,
			parts: null,
		};
		const response = failing ? s3Error(500, 'InternalError', internalError) : respond(entry, rawBody);
		entry.status = response.status;
		requests.push(entry);
		return response;
	});

	return {
		origin: loopback.origin,
		host: loopback.host,
		requests,
		objects,
		/** Answers every request with 500 InternalError (`on`) or serves them again. */
		fail(on = true) {
			failing = on;
		},
		/** describeS3Requests over `entries` (by default every logged request). */
		describe(entries = requests, options) {
			return describeS3Requests(entries, options);
		},
		/**
		 * Resolves once no request has arrived for `ms`, e.g. after a client's
		 * retries that nothing else waits for.
		 */
		async quiet(ms = 1000, timeout = 60000) {
			const deadline = Date.now() + timeout;
			for (;;) {
				const seen = requests.length;
				await delay(ms);
				if (requests.length === seen) return;
				if (Date.now() > deadline) throw new Error('S3 stub requests did not stop arriving');
			}
		},
		close: () => loopback.close(),
	};
}
