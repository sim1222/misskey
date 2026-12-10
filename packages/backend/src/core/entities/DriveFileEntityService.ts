import { forwardRef, Inject, Injectable } from '@nestjs/common';
import { DataSource, In } from 'typeorm';
import * as mfm from 'mfm-js';
import { DI } from '@/di-symbols.js';
import type { NotesRepository, DriveFilesRepository } from '@/models/index.js';
import type { Config } from '@/config.js';
import type { Packed } from '@/misc/schema.js';
import type { User } from '@/models/entities/User.js';
import type { DriveFile } from '@/models/entities/DriveFile.js';
import type { DriveFolder } from '@/models/entities/DriveFolder.js';
import { appendQuery, query } from '@/misc/prelude/url.js';
import { UtilityService } from '../UtilityService.js';
import { UserEntityService } from './UserEntityService.js';
import { DriveFolderEntityService } from './DriveFolderEntityService.js';

type PackOptions = {
	detail?: boolean,
	self?: boolean,
	withUser?: boolean,
};

type DriveFilePackHint = {
	users?: Map<User['id'], Packed<'UserLite'>>;
	folders?: Map<DriveFolder['id'], Packed<'DriveFolder'>>;
};

@Injectable()
export class DriveFileEntityService {
	constructor(
		@Inject(DI.config)
		private config: Config,

		@Inject(DI.db)
		private db: DataSource,

		@Inject(DI.notesRepository)
		private notesRepository: NotesRepository,

		@Inject(DI.driveFilesRepository)
		private driveFilesRepository: DriveFilesRepository,

		// 循環参照のため / for circular dependency
		@Inject(forwardRef(() => UserEntityService))
		private userEntityService: UserEntityService,

		private utilityService: UtilityService,
		private driveFolderEntityService: DriveFolderEntityService,
	) {
	}
	
	public validateFileName(name: string): boolean {
		return (
			(name.trim().length > 0) &&
			(name.length <= 200) &&
			(name.indexOf('\\') === -1) &&
			(name.indexOf('/') === -1) &&
			(name.indexOf('..') === -1)
		);
	}

	public getPublicProperties(file: DriveFile): DriveFile['properties'] {
		if (file.properties.orientation != null) {
			// TODO
			//const properties = structuredClone(file.properties);
			const properties = JSON.parse(JSON.stringify(file.properties));
			if (file.properties.orientation >= 5) {
				[properties.width, properties.height] = [properties.height, properties.width];
			}
			properties.orientation = undefined;
			return properties;
		}

		return file.properties;
	}

	public getPublicUrl(file: DriveFile, thumbnail = false): string | null {
		// リモートかつメディアプロキシ
		if (file.uri != null && file.userHost != null && this.config.mediaProxy != null) {
			return appendQuery(this.config.mediaProxy, query({
				url: file.uri,
				thumbnail: thumbnail ? '1' : undefined,
			}));
		}

		// リモートかつ期限切れはローカルプロキシを試みる
		if (file.uri != null && file.isLink && this.config.proxyRemoteFiles) {
			const key = thumbnail ? file.thumbnailAccessKey : file.webpublicAccessKey;

			if (key && !key.match('/')) {	// 古いものはここにオブジェクトストレージキーが入ってるので除外
				return `${this.config.url}/files/${key}`;
			}
		}

		const isImage = file.type && ['image/png', 'image/apng', 'image/gif', 'image/jpeg', 'image/webp', 'image/svg+xml'].includes(file.type);

		return thumbnail ? (file.thumbnailUrl ?? (isImage ? (file.webpublicUrl ?? file.url) : null)) : (file.webpublicUrl ?? file.url);
	}

	public async calcDriveUsageOf(user: User['id'] | { id: User['id'] }): Promise<number> {
		const id = typeof user === 'object' ? user.id : user;

		const { sum } = await this.driveFilesRepository
			.createQueryBuilder('file')
			.where('file.userId = :id', { id: id })
			.andWhere('file.isLink = FALSE')
			.select('SUM(file.size)', 'sum')
			.getRawOne();

		return parseInt(sum, 10) ?? 0;
	}

	public async calcDriveUsageOfHost(host: string): Promise<number> {
		const { sum } = await this.driveFilesRepository
			.createQueryBuilder('file')
			.where('file.userHost = :host', { host: this.utilityService.toPuny(host) })
			.andWhere('file.isLink = FALSE')
			.select('SUM(file.size)', 'sum')
			.getRawOne();

		return parseInt(sum, 10) ?? 0;
	}

	public async calcDriveUsageOfLocal(): Promise<number> {
		const { sum } = await this.driveFilesRepository
			.createQueryBuilder('file')
			.where('file.userHost IS NULL')
			.andWhere('file.isLink = FALSE')
			.select('SUM(file.size)', 'sum')
			.getRawOne();

		return parseInt(sum, 10) ?? 0;
	}

	public async calcDriveUsageOfRemote(): Promise<number> {
		const { sum } = await this.driveFilesRepository
			.createQueryBuilder('file')
			.where('file.userHost IS NOT NULL')
			.andWhere('file.isLink = FALSE')
			.select('SUM(file.size)', 'sum')
			.getRawOne();

		return parseInt(sum, 10) ?? 0;
	}

	private async packFile(
		file: DriveFile,
		opts: { detail: boolean; self: boolean; withUser?: boolean },
		hint?: DriveFilePackHint,
	): Promise<Packed<'DriveFile'>> {
		const folderPromise = opts.detail && file.folderId
			? (hint?.folders?.has(file.folderId)
				? Promise.resolve({ ...hint.folders.get(file.folderId)! })
				: this.driveFolderEntityService.pack(file.folderId, {
					detail: true,
				}))
			: null;
		const userPromise = (opts.withUser && file.userId)
			? (hint?.users?.has(file.userId)
				? Promise.resolve({ ...hint.users.get(file.userId)! })
				: this.userEntityService.pack(file.userId))
			: null;

		const [folder, user] = (folderPromise != null || userPromise != null)
			? await Promise.all([folderPromise, userPromise])
			: [null, null];

		return {
			id: file.id,
			createdAt: file.createdAt.toISOString(),
			name: file.name,
			type: file.type,
			md5: file.md5,
			size: file.size,
			isSensitive: file.isSensitive,
			blurhash: file.blurhash,
			properties: opts.self ? file.properties : this.getPublicProperties(file),
			url: opts.self ? file.url : this.getPublicUrl(file, false),
			thumbnailUrl: this.getPublicUrl(file, true),
			comment: file.comment,
			folderId: file.folderId,
			folder,
			userId: opts.withUser ? file.userId : null,
			user,
		};
	}

	public async pack(
		src: DriveFile['id'] | DriveFile,
		options?: PackOptions,
	): Promise<Packed<'DriveFile'>> {
		const opts = Object.assign({
			detail: false,
			self: false,
		}, options);

		const file = typeof src === 'object' ? src : await this.driveFilesRepository.findOneByOrFail({ id: src });

		return await this.packFile(file, opts);
	}

	public async packNullable(
		src: DriveFile['id'] | DriveFile,
		options?: PackOptions,
	): Promise<Packed<'DriveFile'> | null> {
		const opts = Object.assign({
			detail: false,
			self: false,
		}, options);

		const file = typeof src === 'object' ? src : await this.driveFilesRepository.findOneBy({ id: src });
		if (file == null) return null;

		return await this.packFile(file, opts);
	}

	public async packMany(
		files: (DriveFile['id'] | DriveFile)[],
		options?: PackOptions,
	): Promise<Packed<'DriveFile'>[]> {
		if (files.length === 0) return [];

		const opts = Object.assign({
			detail: false,
			self: false,
		}, options);

		// Batch-fetch any string-ID files in a single query.
		const missingIds = Array.from(new Set(
			files.filter((f): f is DriveFile['id'] => typeof f === 'string'),
		));
		const fetchedById = new Map<DriveFile['id'], DriveFile>();
		if (missingIds.length > 0) {
			const fetched = await this.driveFilesRepository.findBy({ id: In(missingIds) });
			for (const file of fetched) {
				fetchedById.set(file.id, file);
			}
		}

		// Preserve input order and duplicates while omitting missing IDs (matching packNullable).
		const resolved: DriveFile[] = [];
		for (const src of files) {
			if (typeof src === 'object' && src != null) {
				resolved.push(src);
			} else if (typeof src === 'string') {
				const found = fetchedById.get(src);
				if (found != null) resolved.push(found);
			}
		}
		if (resolved.length === 0) return [];

		// Collect unique users (when withUser) and unique folders (when detail) to batch/deduplicate.
		const userInputsById = new Map<User['id'], User | User['id']>();
		const folderIds = new Set<DriveFolder['id']>();

		if (opts.withUser || opts.detail) {
			for (const file of resolved) {
				if (opts.withUser && file.userId != null) {
					const existing = userInputsById.get(file.userId);
					if (existing == null) {
						userInputsById.set(file.userId, file.user ?? file.userId);
					} else if (file.user != null && (typeof existing === 'string' || (existing.avatar === undefined && file.user.avatar !== undefined))) {
						userInputsById.set(file.userId, file.user);
					}
				}
				if (opts.detail && file.folderId != null) {
					folderIds.add(file.folderId);
				}
			}
		}

		const userInputs = Array.from(userInputsById.values());
		const uniqueFolderIds = Array.from(folderIds);

		let hint: DriveFilePackHint | undefined;
		if (userInputs.length > 0 || uniqueFolderIds.length > 0) {
			const [packedUsers, packedFolders] = await Promise.all([
				userInputs.length > 0
					? this.userEntityService.packMany(userInputs, null, { detail: false })
					: Promise.resolve([] as Packed<'UserLite'>[]),
				uniqueFolderIds.length > 0
					? Promise.all(uniqueFolderIds.map(id => this.driveFolderEntityService.pack(id, { detail: true })))
					: Promise.resolve([] as Packed<'DriveFolder'>[]),
			]);

			hint = {};
			if (packedUsers.length > 0) {
				hint.users = new Map(packedUsers.map(u => [u.id, u] as const));
			}
			if (packedFolders.length > 0) {
				hint.folders = new Map(packedFolders.map(f => [f.id, f] as const));
			}
		}

		return await Promise.all(resolved.map(file => this.packFile(file, opts, hint)));
	}
}
