import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import https from 'node:https';
import { test } from 'node:test';
import { requireBackend } from '../regression/harness.mjs';
import { describeS3Requests, keyShape, startS3Stub } from '../regression/s3-stub.mjs';
import { createTlsFixture } from '../regression/tls-fixture.mjs';

// The S3 stub that stands in for an object storage in the config variants: the
// operations it serves, its failure mode, and the run-independent request records.

const md5 = bytes => createHash('md5').update(bytes).digest('hex');
const key = 'files/0b6e1b2a-3c4d-4e5f-8a9b-0c1d2e3f4a5b.png';
const signature = 'f0e1d2c3b4a5968778695a4b3c2d1e0ff0e1d2c3b4a5968778695a4b3c2d1e0f';
const amzDate = '20261210T010203Z';
const signed = (headers = {}) => ({
	authorization: `AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/20261210/us-east-1/s3/aws4_request, SignedHeaders=host;x-amz-content-sha256;x-amz-date, Signature=${signature}`,
	'x-amz-date': amzDate,
	'x-amz-content-sha256': 'UNSIGNED-PAYLOAD',
	...headers,
});
const usEast1 = { algorithm: 'AWS4-HMAC-SHA256', region: 'us-east-1', service: 's3', signedHeaders: ['host', 'x-amz-content-sha256', 'x-amz-date'] };

/** Starts a TLS fixture and a stub on it, runs `body(stub, send)` and closes both. */
async function withStub(body) {
	const fixture = await createTlsFixture();
	const stub = await startS3Stub({ tls: { key: fixture.keyPem, cert: fixture.certPem } });
	const send = (method, path, { headers = {}, body: payload } = {}) => new Promise((done, reject) => {
		const request = https.request(`${stub.origin}${path}`, { method, headers, ca: fixture.caPem, agent: false }, response => {
			const chunks = [];
			response.on('data', chunk => chunks.push(chunk));
			response.on('end', () => done({ status: response.statusCode, headers: response.headers, body: Buffer.concat(chunks).toString('utf8') }));
		});
		request.on('error', reject);
		request.end(payload);
	});
	try {
		await body(stub, send, fixture);
	} finally {
		await stub.close();
		await fixture.cleanup();
	}
}

const completeBody = parts => `<CompleteMultipartUpload xmlns="http://s3.amazonaws.com/doc/2006-03-01/">${parts.map(([partNumber, etag]) => `<Part><ETag>${etag}</ETag><PartNumber>${partNumber}</PartNumber></Part>`).join('')}</CompleteMultipartUpload>`;

test('PutObject stores the object and the record keeps header facts but no date, key id or signature', () => withStub(async (stub, send) => {
	const body = Buffer.from('original object');
	const headers = signed({
		'content-type': 'image/png', 'cache-control': 'max-age=31536000, immutable', 'content-disposition': 'inline; filename="a.png"',
		'content-length': String(body.length), 'content-md5': createHash('md5').update(body).digest('base64'), 'x-amz-acl': 'public-read', 'x-amz-checksum-crc32': 'AAAAAA==',
	});
	const put = await send('PUT', `/bucket/${key}`, { headers, body });
	assert.equal(put.status, 200);
	assert.equal(put.headers.etag, `"${md5(body)}"`);
	assert.deepEqual(stub.objects.get(`bucket/${key}`), { body, contentType: 'image/png' });
	assert.equal(stub.requests.length, 1);
	assert.equal(stub.requests[0].operation, 'PutObject');
	assert.equal(stub.requests[0].key, key);
	assert.deepEqual(stub.describe(stub.requests, { digest: () => true }), [{
		operation: 'PutObject', method: 'PUT', path: '/bucket/files/<uuid>.png', status: 200,
		headers: { 'cache-control': 'max-age=31536000, immutable', 'content-disposition': 'inline; filename="a.png"', 'content-length': '<present>', 'content-type': 'image/png' },
		headerNames: ['authorization', 'cache-control', 'content-disposition', 'content-length', 'content-md5', 'content-type', 'host', 'x-amz-acl', 'x-amz-checksum-crc32', 'x-amz-content-sha256', 'x-amz-date'],
		hasContentMd5: true, amzContentSha256Kind: 'UNSIGNED-PAYLOAD', hasAmzAcl: true, amzChecksums: ['x-amz-checksum-crc32'],
		authScope: usEast1, md5: md5(body),
	}]);
	const recorded = JSON.stringify(stub.describe());
	for (const secret of [amzDate, '20261210', 'AKIDEXAMPLE', signature, 'Signature']) assert.equal(recorded.includes(secret), false, secret);
	assert.equal(stub.describe()[0].md5, undefined, 'md5 only when digest selects the entry');
}));

test('multipart parts that arrive out of order are assembled and described by partNumber', () => withStub(async (stub, send) => {
	const create = await send('POST', `/bucket/${key}?uploads`, { headers: signed({ 'content-type': 'application/octet-stream' }) });
	assert.equal(create.status, 200);
	const uploadId = /<UploadId>([^<]+)<\/UploadId>/.exec(create.body)[1];
	const parts = [Buffer.alloc(5, 'a'), Buffer.alloc(3, 'b')];
	const second = await send('PUT', `/bucket/${key}?partNumber=2&uploadId=${uploadId}`, { headers: signed({ expect: '100-continue' }), body: parts[1] });
	const first = await send('PUT', `/bucket/${key}?partNumber=1&uploadId=${uploadId}`, { headers: signed(), body: parts[0] });
	assert.deepEqual([first.status, second.status], [200, 200]);
	const etags = [first.headers.etag.replaceAll('"', '&quot;'), second.headers.etag];
	const wrong = await send('POST', `/bucket/${key}?uploadId=${uploadId}`, { headers: signed(), body: completeBody([[1, etags[0]], [2, '"0"']]) });
	assert.equal(wrong.status, 400);
	assert.match(wrong.body, /<Code>InvalidPart<\/Code>/);
	const unordered = await send('POST', `/bucket/${key}?uploadId=${uploadId}`, { headers: signed(), body: completeBody([[2, etags[1]], [1, etags[0]]]) });
	assert.match(unordered.body, /<Code>InvalidPartOrder<\/Code>/);
	const complete = await send('POST', `/bucket/${key}?uploadId=${uploadId}`, { headers: signed({ 'content-type': 'application/xml' }), body: completeBody([[1, etags[0]], [2, etags[1]]]) });
	assert.equal(complete.status, 200);
	const whole = Buffer.concat(parts);
	assert.match(complete.body, new RegExp(`<ETag>"${md5(whole)}-2"</ETag>`));
	assert.deepEqual(stub.objects.get(`bucket/${key}`), { body: whole, contentType: 'application/octet-stream' });
	assert.equal((await send('PUT', `/bucket/${key}?partNumber=3&uploadId=${uploadId}`, { headers: signed(), body: 'late' })).status, 404, 'the upload is gone once completed');

	const records = stub.describe(stub.requests, { alias: name => name === key ? 'large-object' : name, digest: entry => entry.key === key });
	assert.deepEqual(records.map(record => [record.operation, record.path, record.status]), [
		['CreateMultipartUpload', '/bucket/large-object?uploads', 200],
		['UploadPart', '/bucket/large-object?partNumber=1&uploadId=<upload-id>', 200],
		['UploadPart', '/bucket/large-object?partNumber=2&uploadId=<upload-id>', 200],
		['UploadPart', '/bucket/large-object?partNumber=3&uploadId=<upload-id>', 404],
		['CompleteMultipartUpload', '/bucket/large-object?uploadId=<upload-id>', 400],
		['CompleteMultipartUpload', '/bucket/large-object?uploadId=<upload-id>', 400],
		['CompleteMultipartUpload', '/bucket/large-object?uploadId=<upload-id>', 200],
	]);
	assert.equal(records[2].headers.expect, '100-continue');
	assert.deepEqual(records.map(record => record.md5), [undefined, undefined, undefined, undefined, undefined, undefined, md5(whole)], 'only the completed object has a digest');
	assert.deepEqual(records[6].multipartParts, [{ partNumber: 1, size: 5 }, { partNumber: 2, size: 3 }]);
	assert.equal(records.filter(record => record.multipartParts).length, 1);
}));

test('DeleteObject and AbortMultipartUpload remove what they name; other requests get 501', () => withStub(async (stub, send) => {
	await send('PUT', `/bucket/${key}`, { headers: signed(), body: 'to delete' });
	assert.equal((await send('DELETE', `/bucket/${key}`, { headers: signed() })).status, 204);
	assert.equal(stub.objects.has(`bucket/${key}`), false);
	assert.equal((await send('DELETE', `/bucket/${key}`, { headers: signed() })).status, 204, 'deleting a missing key succeeds, as in S3');
	const create = await send('POST', '/bucket/files/aborted?uploads', { headers: signed() });
	const uploadId = /<UploadId>([^<]+)<\/UploadId>/.exec(create.body)[1];
	assert.equal((await send('DELETE', `/bucket/files/aborted?uploadId=${uploadId}`, { headers: signed() })).status, 204);
	assert.equal((await send('PUT', `/bucket/files/aborted?partNumber=1&uploadId=${uploadId}`, { headers: signed(), body: 'x' })).status, 404);
	const unsupported = await send('GET', `/bucket/${key}`);
	assert.equal(unsupported.status, 501);
	assert.match(unsupported.body, /<Code>NotImplemented<\/Code>/);
	assert.equal((await send('PUT', '/bucket', { body: 'no key' })).status, 501);
	assert.deepEqual(stub.describe().map(record => [record.operation, record.path, record.status]), [
		['Unsupported', '/bucket/', 501],
		['PutObject', '/bucket/files/<uuid>.png', 200],
		['DeleteObject', '/bucket/files/<uuid>.png', 204],
		['DeleteObject', '/bucket/files/<uuid>.png', 204],
		['Unsupported', '/bucket/files/<uuid>.png', 501],
		['CreateMultipartUpload', '/bucket/files/aborted?uploads', 200],
		['UploadPart', '/bucket/files/aborted?partNumber=1&uploadId=<upload-id>', 404],
		['AbortMultipartUpload', '/bucket/files/aborted?uploadId=<upload-id>', 204],
	]);
}));

test('fail() answers 500 InternalError and stores nothing until fail(false)', () => withStub(async (stub, send) => {
	await send('PUT', '/bucket/files/kept', { headers: signed(), body: 'kept' });
	stub.fail();
	const put = await send('PUT', `/bucket/${key}`, { headers: signed(), body: 'attempt' });
	assert.equal(put.status, 500);
	assert.match(put.body, /<Error><Code>InternalError<\/Code><Message>We encountered an internal error\. Please try again\.<\/Message>/);
	assert.equal(stub.objects.has(`bucket/${key}`), false);
	assert.equal((await send('DELETE', '/bucket/files/kept', { headers: signed() })).status, 500);
	assert.equal(stub.objects.has('bucket/files/kept'), true);
	assert.equal((await send('POST', '/bucket/files/multi?uploads', { headers: signed() })).status, 500);
	await stub.quiet(50);
	stub.fail(false);
	assert.equal((await send('PUT', `/bucket/${key}`, { headers: signed(), body: 'attempt' })).status, 200);
	const failed = stub.describe(stub.requests.slice(1, 4), { digest: () => true });
	assert.deepEqual(failed.map(record => [record.operation, record.path, record.status, record.md5]), [
		['PutObject', '/bucket/files/<uuid>.png', 500, md5(Buffer.from('attempt'))],
		['DeleteObject', '/bucket/files/kept', 500, undefined],
		['CreateMultipartUpload', '/bucket/files/multi?uploads', 500, undefined],
	]);
}));

test('records classify the payload hash, parse the auth scope, alias keys and sort concurrent PUTs by key', () => withStub(async (stub, send) => {
	const hex = createHash('sha256').update('body').digest('hex');
	await send('PUT', '/bucket/files/hex', { headers: signed({ 'x-amz-content-sha256': hex }), body: 'body' });
	await send('PUT', '/bucket/files/none', { headers: { 'content-type': 'text/plain' }, body: 'body' });
	await send('PUT', '/bucket/files/streaming', { headers: signed({ 'x-amz-content-sha256': 'STREAMING-AWS4-HMAC-SHA256-PAYLOAD', authorization: 'AWS4-HMAC-SHA256 Credential=AKID/20261210/eu-west-1/s3/aws4_request, SignedHeaders=content-md5;host, Signature=00' }), body: 'body' });
	await send('PUT', '/bucket/files/other', { headers: signed({ 'x-amz-content-sha256': 'not a hash', authorization: 'AWS AKID:c2lnbmF0dXJl' }), body: 'body' });
	const byKey = Object.fromEntries(stub.describe().map(record => [record.path, record]));
	assert.deepEqual(Object.keys(byKey), ['/bucket/files/hex', '/bucket/files/none', '/bucket/files/other', '/bucket/files/streaming']);
	assert.equal(byKey['/bucket/files/hex'].amzContentSha256Kind, 'hex');
	assert.deepEqual(byKey['/bucket/files/hex'].authScope, usEast1);
	assert.equal(byKey['/bucket/files/none'].amzContentSha256Kind, 'none');
	assert.equal(byKey['/bucket/files/none'].authScope, null);
	assert.equal(byKey['/bucket/files/none'].hasContentMd5, false);
	assert.equal(byKey['/bucket/files/none'].hasAmzAcl, false);
	assert.deepEqual(byKey['/bucket/files/none'].amzChecksums, []);
	assert.deepEqual(byKey['/bucket/files/none'].headers, { 'content-length': '<present>', 'content-type': 'text/plain' });
	assert.equal(byKey['/bucket/files/streaming'].amzContentSha256Kind, 'STREAMING-AWS4-HMAC-SHA256-PAYLOAD');
	assert.deepEqual(byKey['/bucket/files/streaming'].authScope, { algorithm: 'AWS4-HMAC-SHA256', region: 'eu-west-1', service: 's3', signedHeaders: ['content-md5', 'host'] });
	assert.equal(byKey['/bucket/files/other'].amzContentSha256Kind, 'other');
	assert.deepEqual(byKey['/bucket/files/other'].authScope, { algorithm: 'AWS', region: null, service: null, signedHeaders: [] });
	assert.equal(JSON.stringify(byKey).includes('c2lnbmF0dXJl'), false);

	// An upload's original, webpublic and thumbnail PUTs run concurrently.
	const id = name => `files/${name}-${'0'.repeat(8)}-0000-4000-8000-${'0'.repeat(12)}`;
	const keys = { original: `files/${'1'.repeat(8)}-1111-4111-8111-${'1'.repeat(12)}.jpg`, webpublic: `${id('webpublic')}.jpg`, thumbnail: `${id('thumbnail')}.webp` };
	const labels = new Map(Object.entries(keys).map(([label, objectKey]) => [objectKey, `<f:${label}>`]));
	const mark = stub.requests.length;
	await Promise.all(Object.entries(keys).reverse().map(([label, objectKey]) => send('PUT', `/bucket/${objectKey}`, { headers: signed(), body: label })));
	const inspected = [];
	const records = stub.describe(stub.requests.slice(mark), {
		alias: objectKey => labels.get(objectKey) ?? objectKey,
		digest: entry => entry.key === keys.original,
		inspect: (bytes, entry) => {
			inspected.push(entry.key);
			return entry.key === keys.original ? undefined : { size: bytes.length };
		},
	});
	assert.deepEqual(records.map(record => [record.path, record.md5, record.content]), [
		['/bucket/<f:original>', md5(Buffer.from('original')), undefined],
		['/bucket/<f:thumbnail>', undefined, { size: 'thumbnail'.length }],
		['/bucket/<f:webpublic>', undefined, { size: 'webpublic'.length }],
	]);
	assert.deepEqual(inspected.sort(), Object.values(keys).sort());
	assert.deepEqual(describeS3Requests(stub.requests.slice(mark)).map(record => record.path), [
		'/bucket/files/<uuid>.jpg', '/bucket/files/thumbnail-<uuid>.webp', '/bucket/files/webpublic-<uuid>.jpg',
	]);
	assert.equal(keyShape(keys.webpublic), 'files/webpublic-<uuid>.jpg');
	assert.equal(keyShape(null), null);
}));

test('the AWS SDK the backend uses uploads in parts, puts and deletes against the stub, and sees its failures', () => withStub(async (stub, send, fixture) => {
	const { S3Client, DeleteObjectCommand } = requireBackend('@aws-sdk/client-s3');
	const { Upload } = requireBackend('@aws-sdk/lib-storage');
	const { NodeHttpHandler } = requireBackend('@smithy/node-http-handler');
	const client = new S3Client({
		endpoint: `https://${stub.host}`, credentials: { accessKeyId: 'AKIDEXAMPLE', secretAccessKey: 'regression-secret' }, region: 'us-east-1',
		forcePathStyle: true, maxAttempts: 1, requestChecksumCalculation: 'WHEN_REQUIRED', responseChecksumValidation: 'WHEN_REQUIRED',
		requestHandler: new NodeHttpHandler({ httpsAgent: new https.Agent({ ca: fixture.caPem }) }),
	});
	const mib = 1024 * 1024;
	const large = Buffer.alloc(11 * mib, 'multipart data ');
	await new Upload({ client, params: { Bucket: 'bucket', Key: 'files/large', Body: large, ContentType: 'application/octet-stream' }, partSize: 5 * mib, queueSize: 4 }).done();
	assert.ok(stub.objects.get('bucket/files/large').body.equals(large));
	await new Upload({ client, params: { Bucket: 'bucket', Key: 'files/small.png', Body: Buffer.from('small'), ContentType: 'image/png' } }).done();
	assert.equal(stub.objects.get('bucket/files/small.png').contentType, 'image/png');
	await client.send(new DeleteObjectCommand({ Bucket: 'bucket', Key: 'files/small.png' }));
	assert.equal(stub.objects.has('bucket/files/small.png'), false);
	const records = stub.describe(stub.requests, { digest: () => true });
	assert.deepEqual(records.map(record => [record.operation, record.status]), [
		['CreateMultipartUpload', 200], ['UploadPart', 200], ['UploadPart', 200], ['UploadPart', 200], ['CompleteMultipartUpload', 200],
		['PutObject', 200], ['DeleteObject', 204],
	]);
	assert.deepEqual(records[4].multipartParts, [{ partNumber: 1, size: 5 * mib }, { partNumber: 2, size: 5 * mib }, { partNumber: 3, size: mib }]);
	assert.equal(records[4].md5, md5(large));
	for (const record of records) {
		assert.deepEqual([record.authScope?.region, record.authScope?.service], ['us-east-1', 's3'], record.path);
		// Checksums only when an operation requires one, which none of these does.
		assert.deepEqual([record.amzChecksums, record.headerNames.filter(name => name.includes('checksum'))], [[], []], record.path);
	}
	stub.fail();
	await assert.rejects(client.send(new DeleteObjectCommand({ Bucket: 'bucket', Key: 'files/large' })), error => error.name === 'InternalError' && error.message === 'We encountered an internal error. Please try again.' && error.$metadata.httpStatusCode === 500);
	assert.equal(stub.requests.at(-1).status, 500);
}));
