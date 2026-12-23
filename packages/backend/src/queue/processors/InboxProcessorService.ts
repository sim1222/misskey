import { URL } from 'node:url';
import { Inject, Injectable } from '@nestjs/common';
import { MoreThan } from 'typeorm';
import httpSignature from '@peertube/http-signature';
import { DI } from '@/di-symbols.js';
import type { InstancesRepository, DriveFilesRepository } from '@/models/index.js';
import type { Config } from '@/config.js';
import type Logger from '@/logger.js';
import { MetaService } from '@/core/MetaService.js';
import { ApRequestService } from '@/core/remote/activitypub/ApRequestService.js';
import { FederatedInstanceService } from '@/core/FederatedInstanceService.js';
import { FetchInstanceMetadataService } from '@/core/FetchInstanceMetadataService.js';
import { Cache } from '@/misc/cache.js';
import type { Instance } from '@/models/entities/Instance.js';
import InstanceChart from '@/core/chart/charts/instance.js';
import ApRequestChart from '@/core/chart/charts/ap-request.js';
import FederationChart from '@/core/chart/charts/federation.js';
import { getApId, type InboxActivity } from '@/core/remote/activitypub/type.js';
import { validateActivity } from '@/core/remote/activitypub/validate-activity.js';
import type { CacheableRemoteUser } from '@/models/entities/User.js';
import type { UserPublickey } from '@/models/entities/UserPublickey.js';
import { ApDbResolverService } from '@/core/remote/activitypub/ApDbResolverService.js';
import { StatusError } from '@/misc/status-error.js';
import { UtilityService } from '@/core/UtilityService.js';
import { ApPersonService } from '@/core/remote/activitypub/models/ApPersonService.js';
import { LdSignatureService } from '@/core/remote/activitypub/LdSignatureService.js';
import { LdWorkLimit, type LdWorkLimits } from '@/core/remote/activitypub/LdWorkLimit.js';
import { ApInboxService } from '@/core/remote/activitypub/ApInboxService.js';
import { LongTaskLimit } from '../LongTaskLimit.js';
import { QueueLoggerService } from '../QueueLoggerService.js';
import type Bull from 'bull';
import type { DeliverJobData, InboxJobData } from '../types.js';

// A post needs about 100 values, as many steps and 5,000 applied terms, with context strings of up to 70 characters.
// One that mentions 800 users needs 4,900 values and 4,000 steps, and a poll of 800 choices 4,900 values and 11,200 steps.
const LD_WORK_LIMITS: LdWorkLimits = {
	values: 5000, contextString: 256, derivedCharacters: 256, appliedTerms: 500_000, copiedTerms: 4_000_000, idCharacters: 128 * 1024 * 1024,
	pathSegments: 15_000, fetchedCharacters: 2 * 1024 * 1024,
	quadCharacters: 8 * 1024 * 1024, canonicalizationSteps: 12_000, totalMs: 12_000,
};

// ユーザーのinboxにアクティビティが届いた時の処理
@Injectable()
export class InboxProcessorService {
	private logger: Logger;
	private ldVerifications: LongTaskLimit;

	constructor(
		@Inject(DI.config)
		private config: Config,

		@Inject(DI.instancesRepository)
		private instancesRepository: InstancesRepository,

		@Inject(DI.driveFilesRepository)
		private driveFilesRepository: DriveFilesRepository,

		private utilityService: UtilityService,
		private metaService: MetaService,
		private apInboxService: ApInboxService,
		private federatedInstanceService: FederatedInstanceService,
		private fetchInstanceMetadataService: FetchInstanceMetadataService,
		private ldSignatureService: LdSignatureService,
		private apRequestService: ApRequestService,
		private apPersonService: ApPersonService,
		private apDbResolverService: ApDbResolverService,
		private instanceChart: InstanceChart,
		private apRequestChart: ApRequestChart,
		private federationChart: FederationChart,
		private queueLoggerService: QueueLoggerService,
	) {
		this.logger = this.queueLoggerService.logger.createSubLogger('inbox');
		// Verifications that wait for a context or canonicalize for long leave half of the inbox jobs to other activities.
		this.ldVerifications = new LongTaskLimit(Math.max(1, Math.floor((this.config.inboxJobConcurrency ?? 16) / 2)), 250);
	}

	public async process(job: Pick<Bull.Job<InboxJobData>, 'data'>): Promise<string> {
		const signature = job.data.signature;	// HTTP-signature
		let activity = job.data.activity;

		//#region Log
		// Indenting a deeply nested activity makes it thousands of times longer.
		this.logger.debug(() => JSON.stringify({ ...activity, '@context': undefined }, null, 2));
		//#endregion

		const host = this.utilityService.toPuny(new URL(signature.keyId).hostname);

		// ブロックしてたら中断
		const meta = await this.metaService.fetch();
		if (meta.blockedHosts.includes(host)) {
			return `Blocked request: ${host}`;
		}

		const keyIdLower = signature.keyId.toLowerCase();
		if (keyIdLower.startsWith('acct:')) {
			return `Old keyId is no longer supported. ${keyIdLower}`;
		}

		// HTTP-Signature keyIdを元にDBから取得
		let authUser: {
		user: CacheableRemoteUser;
		key: UserPublickey | null;
	} | null = await this.apDbResolverService.getAuthUserFromKeyId(signature.keyId);

		// keyIdでわからなければ、activity.actorを元にDBから取得 || activity.actorを元にリモートから取得
		if (authUser == null) {
			try {
				authUser = await this.apDbResolverService.getAuthUserFromApId(getApId(activity.actor));
			} catch (err) {
			// 対象が4xxならスキップ
				if (err instanceof StatusError) {
					if (err.isClientError) {
						return `skip: Ignored deleted actors on both ends ${activity.actor} - ${err.statusCode}`;
					}
					throw `Error in actor ${activity.actor} - ${err.statusCode ?? err}`;
				}
			}
		}

		// それでもわからなければ終了
		if (authUser == null) {
			return 'skip: failed to resolve user';
		}

		// publicKey がなくても終了
		if (authUser.key == null) {
			return 'skip: failed to resolve user publicKey';
		}

		// HTTP-Signatureの検証
		const httpSignatureValidated = httpSignature.verifySignature(signature, authUser.key.keyPem);

		// また、signatureのsignerは、activity.actorと一致する必要がある
		if (!httpSignatureValidated || authUser.user.uri !== activity.actor) {
		// 一致しなくても、でもLD-Signatureがありそうならそっちも見る
			if (activity.signature) {
				if (activity.signature.type !== 'RsaSignature2017') {
					return `skip: unsupported LD-signature type ${activity.signature.type}`;
				}

				// activity.signature.creator: https://example.oom/users/user#main-key
				// みたいになっててUserを引っ張れば公開キーも入ることを期待する
				if (activity.signature.creator) {
					const candicate = activity.signature.creator.replace(/#.*/, '');
					await this.apPersonService.resolvePerson(candicate).catch(() => null);
				}

				// keyIdからLD-Signatureのユーザーを取得
				authUser = await this.apDbResolverService.getAuthUserFromKeyId(activity.signature.creator);
				if (authUser == null) {
					return 'skip: LD-Signatureのユーザーが取得できませんでした';
				}

				if (authUser.key == null) {
					return 'skip: LD-SignatureのユーザーはpublicKeyを持っていませんでした';
				}
				const { keyPem } = authUser.key;

				// LD-Signature検証
				const signed = await this.ldVerifications.run(stop => this.readSigned(activity, keyPem, stop));
				if (typeof signed === 'string') return signed;
				activity = signed;

				// もう一度actorチェック
				if (authUser.user.uri !== activity.actor) {
					return `skip: LD-Signature user(${authUser.user.uri}) !== activity.actor(${activity.actor})`;
				}

				// ブロックしてたら中断
				const ldHost = this.utilityService.extractDbHost(authUser.user.uri);
				if (meta.blockedHosts.includes(ldHost)) {
					return `Blocked request: ${ldHost}`;
				}
			} else {
				return `skip: http-signature verification failed and no LD-Signature. keyId=${signature.keyId}`;
			}
		}

		// activity.idがあればホストが署名者のホストであることを確認する
		if (typeof activity.id === 'string') {
			const signerHost = this.utilityService.extractDbHost(authUser.user.uri!);
			const activityIdHost = this.utilityService.extractDbHost(activity.id);
			if (signerHost !== activityIdHost) {
				return `skip: signerHost(${signerHost}) !== activity.id host(${activityIdHost}`;
			}
		}

		// Update stats
		this.federatedInstanceService.registerOrFetchInstanceDoc(authUser.user.host).then(i => {
			this.instancesRepository.update(i.id, {
				latestRequestReceivedAt: new Date(),
				lastCommunicatedAt: new Date(),
				isNotResponding: false,
			});

			this.fetchInstanceMetadataService.fetchInstanceMetadata(i);

			this.instanceChart.requestReceived(i.host);
			this.apRequestChart.inbox();
			this.federationChart.inbox(i.host);
		});

		// アクティビティを処理
		await this.apInboxService.performActivity(authUser.user, activity);
		return 'ok';
	}

	/** The activity as its LD signature covers it, or why it is skipped. */
	private async readSigned(activity: InboxActivity, keyPem: string, stop: AbortSignal): Promise<InboxActivity | string> {
		const limit = new LdWorkLimit(LD_WORK_LIMITS, stop);
		const ldSignature = this.ldSignatureService.use(limit);
		const { signature: proof, ...unsigned } = activity;
		const skip = (reason: string): string => {
			if (limit.exceeded) this.logger.warn(`${limit.exceeded.message} activity=${activity.id}`);
			// Fails the job, which is then retried: the document can pass once its context arrives or the server is less busy.
			else limit.signal.throwIfAborted();
			return `skip: ${reason}`;
		};

		let signed: InboxActivity;
		try {
			limit.addDocument(activity);
			const compacted = await ldSignature.compact(unsigned);
			ldSignature.checkForForbiddenDirectives(compacted);
			if (!validateActivity(compacted)) return skip('invalid compacted LD-signature activity');
			signed = { ...compacted, signature: proof };
			ldSignature.freeze();
		} catch {
			return skip('failed to compact LD-signature activity');
		}

		const verified = await ldSignature.verifyRsaSignature2017(signed, keyPem).catch(() => false);
		return verified ? signed : skip('LD-Signatureの検証に失敗しました');
	}
}
