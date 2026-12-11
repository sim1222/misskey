import { once } from 'node:events';
import { Agent, createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { jest } from '@jest/globals';
import { Test } from '@nestjs/testing';
import { CompleteMultipartUploadCommand, CreateMultipartUploadCommand, DeleteObjectCommand, PutObjectCommand, UploadPartCommand } from '@aws-sdk/client-s3';
import type { S3Client } from '@aws-sdk/client-s3';
import { Upload as S3Upload } from '@aws-sdk/lib-storage';
import type { NodeHttpHandler } from '@smithy/node-http-handler';
import { Meta } from '@/models/entities/Meta.js';
import { S3Service } from '@/core/S3Service.js';
import { DriveService } from '@/core/DriveService.js';
import { MetaService } from '@/core/MetaService.js';
import type { HttpRequestService } from '@/core/HttpRequestService.js';
import type { Config } from '@/config.js';

const mib = 1024 * 1024;
const storage = (values: Partial<Meta> = {}): Meta => Object.assign(new Meta(), {
	useObjectStorage: true,
	objectStorageBucket: 'bucket',
	objectStorageAccessKey: 'access-key',
	objectStorageSecretKey: 'secret-key',
	objectStorageEndpoint: 'storage.example:9000',
	objectStorageRegion: null,
	objectStorageUseSSL: true,
	objectStorageUseProxy: true,
	objectStorageS3ForcePathStyle: true,
	objectStorageSetPublicRead: false,
	...values,
});

describe('S3Service', () => {
	const agent = new Agent();
	const getAgentByUrl = jest.fn<HttpRequestService['getAgentByUrl']>(() => agent);
	const s3Service = new S3Service({} as Config, { getAgentByUrl } as unknown as HttpRequestService);
	const agentUrl = () => getAgentByUrl.mock.calls.at(-1)?.[0].href;

	afterAll(() => agent.destroy());

	it.each([[true, 'https:'], [false, 'http:']])('adds the scheme of objectStorageUseSSL=%s to an endpoint without one', async (useSSL, protocol) => {
		const client = s3Service.getS3(storage({ objectStorageUseSSL: useSSL }));
		expect(await client.config.endpoint?.()).toMatchObject({ protocol, hostname: 'storage.example', port: 9000 });
		expect(agentUrl()).toBe(`${protocol}//storage.example:9000/`);
	});

	it.each([
		['https://storage.example:9000', true, 'https:', 'https://https//storage.example:9000'],
		['http://storage.example:9000', false, 'http:', 'http://http//storage.example:9000'],
	])('keeps the scheme of the endpoint %s with objectStorageUseSSL=%s', async (endpoint, useSSL, protocol, url) => {
		const client = s3Service.getS3(storage({ objectStorageEndpoint: endpoint, objectStorageUseSSL: useSSL }));
		expect(await client.config.endpoint?.()).toMatchObject({ protocol, hostname: 'storage.example', port: 9000 });
		expect(agentUrl()).toBe(url);
	});

	it.each([true, false])('leaves AWS endpoints to the client, without path-style, over HTTPS (objectStorageUseSSL=%s)', async useSSL => {
		const client = s3Service.getS3(storage({ objectStorageEndpoint: null, objectStorageUseSSL: useSSL, objectStorageS3ForcePathStyle: true }));
		expect(client.config.endpoint).toBeUndefined();
		expect(client.config.forcePathStyle).toBe(false);
		expect(agentUrl()).toBe('https://example.net/');
	});

	it.each([true, false])('uses objectStorageS3ForcePathStyle=%s with an endpoint', forcePathStyle => {
		expect(s3Service.getS3(storage({ objectStorageS3ForcePathStyle: forcePathStyle })).config.forcePathStyle).toBe(forcePathStyle);
	});

	it.each([[null, 'us-east-1'], ['', 'us-east-1'], ['eu-west-1', 'eu-west-1']])('signs for region %j as %s', async (region, expected) => {
		expect(await s3Service.getS3(storage({ objectStorageRegion: region })).config.region()).toBe(expected);
	});

	it.each([true, false])('asks HttpRequestService for the agent with objectStorageUseProxy=%s', useProxy => {
		s3Service.getS3(storage({ objectStorageUseProxy: useProxy }));
		expect(getAgentByUrl).toHaveBeenLastCalledWith(expect.any(URL), !useProxy);
	});

	it('uses the keys, four attempts, redirects to the bucket region and checksums only when required', async () => {
		const { config } = s3Service.getS3(storage());
		expect(await config.credentials()).toMatchObject({ accessKeyId: 'access-key', secretAccessKey: 'secret-key' });
		expect(await config.maxAttempts()).toBe(4);
		expect(config.followRegionRedirects).toBe(true);
		expect(await config.requestChecksumCalculation()).toBe('WHEN_REQUIRED');
		expect(await config.responseChecksumValidation()).toBe('WHEN_REQUIRED');
	});

	const awsUrl = async (client: S3Client) => {
		let url: string | undefined;
		client.middlewareStack.add(() => async args => {
			const request = args.request as { protocol: string; hostname: string; path: string };
			url = `${request.protocol}//${request.hostname}${request.path}`;
			throw new Error('stopped before sending');
		}, { step: 'finalizeRequest', priority: 'low' });
		await expect(client.send(new DeleteObjectCommand({ Bucket: 'bucket', Key: 'files/a.png' }))).rejects.toThrow('stopped before sending');
		return url;
	};

	it.each([[null, 'https://bucket.s3.us-east-1.amazonaws.com/files/a.png'], ['eu-west-1', 'https://bucket.s3.eu-west-1.amazonaws.com/files/a.png']])('reaches AWS for region %j at %s', async (region, expected) => {
		expect(await awsUrl(s3Service.getS3(storage({ objectStorageEndpoint: null, objectStorageRegion: region })))).toBe(expected);
	});

	const withEnv = async (env: Record<string, string>, run: () => Promise<void>) => {
		const saved = Object.fromEntries(Object.keys(env).map(name => [name, process.env[name]]));
		Object.assign(process.env, env);
		try {
			await run();
		} finally {
			for (const [name, value] of Object.entries(saved)) {
				if (value === undefined) delete process.env[name];
				else process.env[name] = value;
			}
		}
	};

	it('keeps its retry mode, defaults mode and AWS endpoint whatever the AWS_* environment says', () => withEnv({
		AWS_RETRY_MODE: 'adaptive',
		AWS_DEFAULTS_MODE: 'in-region',
		AWS_USE_FIPS_ENDPOINT: 'true',
		AWS_USE_DUALSTACK_ENDPOINT: 'true',
		AWS_ENDPOINT_URL_S3: 'http://configured.example:9000',
	}, async () => {
		const client = s3Service.getS3(storage({ objectStorageEndpoint: null }));
		expect(await awsUrl(client)).toBe('https://bucket.s3.us-east-1.amazonaws.com/files/a.png');
		expect(client.config.ignoreConfiguredEndpointUrls).toBe(true);
		expect(await client.config.retryStrategy()).toMatchObject({ mode: 'standard' });
		expect(await client.config.defaultsMode()).toBe('legacy');
		expect(await client.config.useFipsEndpoint()).toBe(false);
		expect(await client.config.useDualstackEndpoint()).toBe(false);
	}));

	it.each<[string, Partial<Meta>, { accessKeyId: string; secretAccessKey: string }]>([
		['the meta with both keys', {}, { accessKeyId: 'access-key', secretAccessKey: 'secret-key' }],
		['the default chain without an access key', { objectStorageAccessKey: null }, { accessKeyId: 'env-access-key', secretAccessKey: 'env-secret-key' }],
		['the default chain with an empty secret key', { objectStorageSecretKey: '' }, { accessKeyId: 'env-access-key', secretAccessKey: 'env-secret-key' }],
	])('takes the credentials from %s', (_, keys, expected) => withEnv({
		AWS_ACCESS_KEY_ID: 'env-access-key',
		AWS_SECRET_ACCESS_KEY: 'env-secret-key',
	}, async () => {
		expect(await s3Service.getS3(storage(keys)).config.credentials()).toMatchObject(expected);
	}));

	it('sends requests through the agent from HttpRequestService with a 120 s idle timeout', async () => {
		const requests: { method?: string; url?: string; authorization?: string }[] = [];
		const server = createServer((request, response) => {
			requests.push({ method: request.method, url: request.url, authorization: request.headers.authorization });
			request.resume().on('end', () => response.writeHead(204).end());
		});
		server.listen(0, '127.0.0.1');
		await once(server, 'listening');
		const connect = jest.spyOn(agent, 'createConnection');
		try {
			const { port } = server.address() as AddressInfo;
			const client = s3Service.getS3(storage({ objectStorageEndpoint: `127.0.0.1:${port}`, objectStorageUseSSL: false }));
			await client.send(new DeleteObjectCommand({ Bucket: 'bucket', Key: 'files/a b.png' }));
			expect(connect).toHaveBeenCalled();
			expect(requests).toEqual([{ method: 'DELETE', url: '/bucket/files/a%20b.png?x-id=DeleteObject', authorization: expect.stringContaining('/us-east-1/s3/aws4_request') }]);
			expect((client.config.requestHandler as NodeHttpHandler).httpHandlerConfigs()).toMatchObject({ httpAgent: agent, httpsAgent: agent, socketTimeout: 120000 });
		} finally {
			connect.mockRestore();
			server.close();
		}
	});

	it.each([[mib - 1, undefined], [mib, '100-continue'], [2 * mib, '100-continue']])('sends a %d-byte body through the agent from HttpRequestService with Expect %s', async (size, expectHeader) => {
		const bodyAgent = new Agent();
		const received: { expect?: string; size: number }[] = [];
		const server = createServer((request, response) => {
			let length = 0;
			request.on('data', (chunk: Buffer) => { length += chunk.length; }).on('end', () => {
				received.push({ expect: request.headers.expect, size: length });
				response.writeHead(200).end();
			});
		});
		server.listen(0, '127.0.0.1');
		await once(server, 'listening');
		getAgentByUrl.mockReturnValueOnce(bodyAgent);
		const connect = jest.spyOn(bodyAgent, 'createConnection');
		try {
			const { port } = server.address() as AddressInfo;
			const client = s3Service.getS3(storage({ objectStorageEndpoint: `127.0.0.1:${port}`, objectStorageUseSSL: false }));
			await client.send(new PutObjectCommand({ Bucket: 'bucket', Key: 'files/large.bin', Body: Buffer.alloc(size) }));
			expect(connect).toHaveBeenCalledTimes(1);
			expect(received).toEqual([{ expect: expectHeader, size }]);
		} finally {
			connect.mockRestore();
			bodyAgent.destroy();
			server.close();
		}
	});
});

describe('DriveService with an object storage', () => {
	type Sent = { command: string; input: Record<string, unknown> };
	let meta = storage();
	const sent: Sent[] = [];
	const agent = new Agent();
	const s3Service = new S3Service({} as Config, { getAgentByUrl: () => agent } as unknown as HttpRequestService);
	const send = jest.fn(async (command: { constructor: { name: string }; input: Record<string, unknown> }) => {
		sent.push({ command: command.constructor.name, input: command.input });
		switch (command.constructor.name) {
			case CreateMultipartUploadCommand.name: return { UploadId: 'upload-id' };
			case UploadPartCommand.name: return { ETag: `"part-${command.input.PartNumber}"` };
			case CompleteMultipartUploadCommand.name: return { Bucket: command.input.Bucket, Key: command.input.Key, Location: 'location' };
			default: return { ETag: '"etag"' };
		}
	});
	const getS3 = (value: Meta): S3Client => {
		const client = s3Service.getS3(value);
		client.send = send as unknown as S3Client['send'];
		return client;
	};
	let driveService: DriveService;
	type Upload = (key: string, stream: Buffer, type: string, filename?: string) => Promise<void>;
	const upload: Upload = (...args) => (driveService as unknown as { upload: Upload }).upload(...args);
	const bodySize = (input: Record<string, unknown>) => (input.Body as Buffer).length;

	beforeAll(async () => {
		const module = await Test.createTestingModule({
			providers: [
				DriveService,
				{ provide: MetaService, useValue: { fetch: async () => meta } },
				{ provide: S3Service, useValue: { getS3 } },
			],
		}).useMocker(() => ({})).compile();
		driveService = module.get(DriveService);
	});
	beforeEach(() => {
		sent.length = 0;
		send.mockClear();
	});
	afterAll(() => agent.destroy());

	it.each([['an S3-compatible endpoint', 'storage.example'], ['AWS', null]])('uploads in 8 MiB parts to %s', async (_, endpoint) => {
		meta = storage({ objectStorageEndpoint: endpoint });
		await upload('files/large.bin', Buffer.alloc(9 * mib), 'application/octet-stream', 'large.bin');
		expect(sent.map(({ command }) => command)).toEqual([CreateMultipartUploadCommand.name, UploadPartCommand.name, UploadPartCommand.name, CompleteMultipartUploadCommand.name]);
		expect(sent[0].input).toEqual({
			Bucket: 'bucket', Key: 'files/large.bin', ContentType: 'application/octet-stream', CacheControl: 'max-age=31536000, immutable', ContentDisposition: 'inline; filename="large.bin"', Body: undefined,
		});
		expect(sent.slice(1, 3).map(({ input }) => [input.PartNumber, bodySize(input)])).toEqual([[1, 8 * mib], [2, mib]]);
	});

	it.each([['storage.googleapis.com', 500 * mib], ['storage.example', 8 * mib], [null, 8 * mib]])('gives the upload to endpoint %s parts of %d bytes', async (endpoint, partSize) => {
		meta = storage({ objectStorageEndpoint: endpoint });
		const partSizes: number[] = [];
		const done = jest.spyOn(S3Upload.prototype, 'done').mockImplementation(function (this: S3Upload) {
			partSizes.push((this as unknown as { partSize: number }).partSize);
			return Promise.resolve({ $metadata: {} });
		});
		try {
			await upload('files/a.bin', Buffer.from('bin'), 'application/octet-stream');
			expect(partSizes).toEqual([partSize]);
		} finally {
			done.mockRestore();
		}
	});

	it('asks for public-read with objectStorageSetPublicRead', async () => {
		meta = storage({ objectStorageSetPublicRead: true });
		await upload('files/a.png', Buffer.from('png'), 'image/apng', 'a.png');
		expect(sent).toEqual([{ command: PutObjectCommand.name, input: expect.objectContaining({ ACL: 'public-read', ContentType: 'image/png', ContentDisposition: 'inline; filename="a.png"' }) }]);
	});

	it('deletes the key from the bucket and passes on the client\'s error', async () => {
		meta = storage();
		await driveService.deleteObjectStorageFile('files/a.png');
		expect(sent).toEqual([{ command: DeleteObjectCommand.name, input: { Bucket: 'bucket', Key: 'files/a.png' } }]);
		const failure = Object.assign(new Error('We encountered an internal error. Please try again.'), { name: 'InternalError' });
		send.mockRejectedValueOnce(failure);
		await expect(driveService.deleteObjectStorageFile('files/b.png')).rejects.toBe(failure);
	});
});
