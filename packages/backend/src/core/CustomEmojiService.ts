import { Inject, Injectable } from '@nestjs/common';
import { DataSource, In, IsNull } from 'typeorm';
import { GlobalEventService } from '@/core/GlobalEventService.js';
import { DI } from '@/di-symbols.js';
import type { Config } from '@/config.js';
import { IdService } from '@/core/IdService.js';
import type { DriveFile } from '@/models/entities/DriveFile.js';
import type { Emoji } from '@/models/entities/Emoji.js';
import { Cache } from '@/misc/cache.js';
import { query } from '@/misc/prelude/url.js';
import type { Note } from '@/models/entities/Note.js';
import type { EmojisRepository } from '@/models/index.js';
import { UtilityService } from './UtilityService.js';
import { ReactionService } from './ReactionService.js';

/**
 * 添付用絵文字情報
 */
type PopulatedEmoji = {
	name: string;
	url: string;
};

@Injectable()
export class CustomEmojiService {
	private cache: Cache<Emoji | null>;

	constructor(
		@Inject(DI.config)
		private config: Config,

		@Inject(DI.db)
		private db: DataSource,

		@Inject(DI.emojisRepository)
		private emojisRepository: EmojisRepository,

		private idService: IdService,
		private globalEventServie: GlobalEventService,
		private utilityService: UtilityService,
		private reactionService: ReactionService,
	) {
		this.cache = new Cache<Emoji | null>(1000 * 60 * 60 * 12);
	}

	public async add(data: {
		driveFile: DriveFile;
		name: string;
		category: string | null;
		aliases: string[];
		host: string | null;
	}): Promise<Emoji> {
		const emoji = await this.emojisRepository.insert({
			id: this.idService.genId(),
			updatedAt: new Date(),
			name: data.name,
			category: data.category,
			host: data.host,
			aliases: data.aliases,
			originalUrl: data.driveFile.url,
			publicUrl: data.driveFile.webpublicUrl ?? data.driveFile.url,
			type: data.driveFile.webpublicType ?? data.driveFile.type,
		}).then(x => this.emojisRepository.findOneByOrFail(x.identifiers[0]));

		await this.db.queryResultCache!.remove(['meta_emojis']);

		return emoji;
	}
	
	private normalizeHost(src: string | undefined, noteUserHost: string | null): string | null {
	// クエリに使うホスト
		let host = src === '.' ? null	// .はローカルホスト (ここがマッチするのはリアクションのみ)
			: src === undefined ? noteUserHost	// ノートなどでホスト省略表記の場合はローカルホスト (ここがリアクションにマッチすることはない)
			: this.utilityService.isSelfHost(src) ? null	// 自ホスト指定
			: (src || noteUserHost);	// 指定されたホスト || ノートなどの所有者のホスト (こっちがリアクションにマッチすることはない)

		host = this.utilityService.toPunyNullable(host);

		return host;
	}

	private parseEmojiStr(emojiName: string, noteUserHost: string | null) {
		const match = emojiName.match(/^(\w+)(?:@([\w.-]+))?$/);
		if (!match) return { name: null, host: null };

		const name = match[1];

		// ホスト正規化
		const host = this.utilityService.toPunyNullable(this.normalizeHost(match[2], noteUserHost));

		return { name, host };
	}

	/**
 * 添付用絵文字情報を解決する
 * @param emojiName ノートやユーザープロフィールに添付された、またはリアクションのカスタム絵文字名 (:は含めない, リアクションでローカルホストの場合は@.を付ける (これはdecodeReactionで可能))
 * @param noteUserHost ノートやユーザープロフィールの所有者のホスト
 * @returns 絵文字情報, nullは未マッチを意味する
 */
	public async populateEmoji(emojiName: string, noteUserHost: string | null): Promise<PopulatedEmoji | null> {
		const { name, host } = this.parseEmojiStr(emojiName, noteUserHost);
		if (name == null) return null;

		const queryOrNull = async () => (await this.emojisRepository.findOneBy({
			name,
			host: host ?? IsNull(),
		})) ?? null;

		const emoji = await this.cache.fetch(`${name} ${host}`, queryOrNull);

		if (emoji == null) return null;

		const isLocal = emoji.host == null;
		const emojiUrl = emoji.publicUrl || emoji.originalUrl; // || emoji.originalUrl してるのは後方互換性のため
		const url = isLocal ? emojiUrl : this.proxiedUrl(emojiUrl);
		if (url == null) return null;

		return {
			name: emojiName,
			url,
		};
	}

	/** null when the URL cannot be parsed. */
	private proxiedUrl(url: string): string | null {
		const parsed = URL.parse(url);
		return parsed && `${this.config.url}/proxy/${encodeURIComponent(parsed.pathname)}?${query({ url })}`;
	}

	/**
 * 複数の添付用絵文字情報を解決する (キャシュ付き, 存在しないものは結果から除外される)
 */
	public async populateEmojis(emojiNames: string[], noteUserHost: string | null): Promise<PopulatedEmoji[]> {
		const emojis = await Promise.all(emojiNames.map(x => this.populateEmoji(x, noteUserHost)));
		return emojis.filter((x): x is PopulatedEmoji => x != null);
	}

	public aggregateNoteEmojis(notes: Note[], options?: { includeUserEmojis?: boolean }) {
		const includeUserEmojis = options?.includeUserEmojis ?? true;
		const emojis: { name: string; host: string | null; }[] = [];
		const seen = new Set<string>();
		const addEmoji = (name: string | null, host: string | null) => {
			if (name == null) return;
			const key = `${name} ${host}`;
			if (seen.has(key)) return;
			seen.add(key);
			emojis.push({ name, host });
		};
		const collectFromNote = (note: Note) => {
			for (const e of note.emojis) {
				const parsed = this.parseEmojiStr(e, note.userHost);
				addEmoji(parsed.name, parsed.host);
			}
			for (const key of Object.keys(note.reactions)) {
				if (!key.startsWith(':')) continue;
				const decoded = this.reactionService.decodeReaction(key);
				if (decoded.name != null) {
					const parsed = this.parseEmojiStr(decoded.reaction.replace(/:/g, ''), note.userHost);
					addEmoji(parsed.name, parsed.host);
				}
			}
			if (includeUserEmojis && note.user) {
				for (const e of note.user.emojis) {
					const parsed = this.parseEmojiStr(e, note.userHost);
					addEmoji(parsed.name, parsed.host);
				}
			}
		};

		for (const note of notes) {
			collectFromNote(note);
			if (note.renote) {
				collectFromNote(note.renote);
			}
			if (note.reply) {
				collectFromNote(note.reply);
			}
		}
		return emojis;
	}

	/**
 * 与えられた絵文字のリストをデータベースから取得し、キャッシュに追加します
 */
	public async prefetchEmojis(emojis: { name: string; host: string | null; }[]): Promise<void> {
		const notCachedByKey = new Map<string, { name: string; host: string | null; }>();
		for (const emoji of emojis) {
			const key = `${emoji.name} ${emoji.host}`;
			if (notCachedByKey.has(key)) continue;
			if (this.cache.get(key) === undefined) {
				notCachedByKey.set(key, emoji);
			}
		}
		if (notCachedByKey.size === 0) return;

		const namesByHost = new Map<string | null, string[]>();
		for (const emoji of notCachedByKey.values()) {
			let names = namesByHost.get(emoji.host);
			if (names == null) {
				names = [];
				namesByHost.set(emoji.host, names);
			}
			names.push(emoji.name);
		}

		const emojisQuery = Array.from(namesByHost.entries()).map(([host, names]) => ({
			name: In(names),
			host: host ?? IsNull(),
		}));

		const _emojis = await this.emojisRepository.find({
			where: emojisQuery,
			select: { name: true, host: true, originalUrl: true, publicUrl: true },
		});

		const foundKeys = new Set<string>();
		for (const emoji of _emojis) {
			const key = `${emoji.name} ${emoji.host}`;
			foundKeys.add(key);
			this.cache.set(key, emoji);
		}
		// Cache missing entries as null to match populateEmoji's negative-cache behavior.
		for (const key of notCachedByKey.keys()) {
			if (!foundKeys.has(key)) {
				this.cache.set(key, null);
			}
		}
	}
}
