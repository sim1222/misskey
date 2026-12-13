import { URL } from 'node:url';
import { Inject, Injectable } from '@nestjs/common';
import { S3Client } from '@aws-sdk/client-s3';
import { NodeHttpHandler } from '@smithy/node-http-handler';
import { DI } from '@/di-symbols.js';
import type { Config } from '@/config.js';
import type { Meta } from '@/models/entities/Meta.js';
import { HttpRequestService } from './HttpRequestService.js';

@Injectable()
export class S3Service {
	constructor(
		@Inject(DI.config)
		private config: Config,

		private httpRequestService: HttpRequestService,
	) {
	}

	public getS3(meta: Meta) {
		// The agent URL keeps its pre-existing form, even for an endpoint that already has a scheme.
		const u = meta.objectStorageEndpoint != null
			? `${meta.objectStorageUseSSL ? 'https://' : 'http://'}${meta.objectStorageEndpoint}`
			// Without an endpoint the client reaches AWS over HTTPS.
			: 'https://example.net';
		const agent = this.httpRequestService.getAgentByUrl(new URL(u), !meta.objectStorageUseProxy);

		return new S3Client({
			endpoint: !meta.objectStorageEndpoint ? undefined // AWS with endPoint omitted
				: /^https?:\/\//.test(meta.objectStorageEndpoint) ? meta.objectStorageEndpoint
				: `${meta.objectStorageUseSSL ? 'https://' : 'http://'}${meta.objectStorageEndpoint}`,
			// Without both keys the default credential chain applies, as with aws-sdk v2.
			credentials: meta.objectStorageAccessKey && meta.objectStorageSecretKey ? {
				accessKeyId: meta.objectStorageAccessKey,
				secretAccessKey: meta.objectStorageSecretKey,
			} : undefined,
			// eslint-disable-next-line @typescript-eslint/prefer-nullish-coalescing -- Empty strings also use the default.
			region: meta.objectStorageRegion || 'us-east-1',
			forcePathStyle: !meta.objectStorageEndpoint	// AWS with endPoint omitted
				? false
				: meta.objectStorageS3ForcePathStyle,
			followRegionRedirects: true,
			// Set here so that AWS_* environment variables and shared AWS config files cannot change them.
			defaultsMode: 'legacy',
			retryMode: 'standard',
			useFipsEndpoint: false,
			useDualstackEndpoint: false,
			ignoreConfiguredEndpointUrls: true,
			// Four attempts, as with aws-sdk v2.
			maxAttempts: 4,
			// S3-compatible stores may reject the checksums the client sends by default.
			requestChecksumCalculation: 'WHEN_REQUIRED',
			responseChecksumValidation: 'WHEN_REQUIRED',
			// Expect: 100-continue from 1 MiB, as with aws-sdk v2.
			expectContinueHeader: 1024 * 1024,
			// A 120 s idle timeout per attempt, as with aws-sdk v2.
			requestHandler: new NodeHttpHandler({ httpsAgent: agent, httpAgent: agent, socketTimeout: 120000 }),
		});
	}
}
