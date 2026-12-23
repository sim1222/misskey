import { setImmediate as nextTurn } from 'node:timers/promises';
import { Test } from '@nestjs/testing';
import { DI } from '@/di-symbols.js';
import { PollService } from '@/core/PollService.js';
import { QueueService } from '@/core/QueueService.js';
import { RelayService } from '@/core/RelayService.js';
import { UserEntityService } from '@/core/entities/UserEntityService.js';
import { ApDeliverManagerService } from '@/core/remote/activitypub/ApDeliverManagerService.js';
import { ApMfmService } from '@/core/remote/activitypub/ApMfmService.js';
import { ApRendererService } from '@/core/remote/activitypub/ApRendererService.js';
import type { Note } from '@/models/entities/Note.js';
import type { User } from '@/models/entities/User.js';

const PUBLIC = 'https://www.w3.org/ns/activitystreams#Public';
const followers = 'https://local.test/users/author/followers';

type Update = { type: string; actor: string; to: string[]; cc?: string[]; object: { id: string; type: string; to: string[]; cc: string[]; oneOf: { name: string; replies: { totalItems: number } }[] } };

const user = (id: string, host: string | null, fields: object = {}) => ({ id, username: id, host, uri: host && `https://${host}/users/${id}`, inbox: host && `https://${host}/users/${id}/inbox`, sharedInbox: host && `https://${host}/inbox`, ...fields }) as unknown as User;
const isRemote = ({ host }: Pick<User, 'host'>) => host != null;
const users = [
	user('author', null), user('local', null), user('follower', 'followers.test'),
	user('mentioned', 'mentioned.test'), user('replied', 'replied.test'), user('quoted', 'quoted.test'),
];

/** Delivers the update of a poll by `author`, whom `follower` follows, and returns where it went. */
async function deliverUpdate(fields: Partial<Note> = {}) {
	const mentions = (fields.mentions ?? []).map(id => users.find(candidate => candidate.id === id)!);
	const note = {
		id: 'poll', userId: 'author', userHost: null, uri: null, text: 'question', cw: null, visibility: 'public', localOnly: false, hasPoll: true,
		replyId: null, replyUserId: null, renoteId: null, renoteUserId: null, createdAt: new Date(0), mentions: [], emojis: [], tags: [], fileIds: [],
		mentionedRemoteUsers: JSON.stringify(mentions.filter(isRemote).map(({ uri }) => ({ uri }))), ...fields,
	} as unknown as Note;
	const deliveries: { activity: Update; to: string }[] = [];
	const findUsers = async ({ id, host }: { id: string | { value: unknown[] }; host?: object }) => users.filter(candidate =>
		(typeof id === 'string' ? candidate.id === id : id.value.includes(candidate.id)) && (host == null || isRemote(candidate)));
	const module = await Test.createTestingModule({ providers: [
		PollService, ApDeliverManagerService, ApRendererService,
		{ provide: DI.config, useValue: { url: 'https://local.test' } },
		{ provide: DI.notesRepository, useValue: { findOneBy: async ({ id }: { id: string }) => id === note.id ? note : null } },
		{ provide: DI.usersRepository, useValue: { findBy: findUsers, findOneBy: async (where: { id: string }) => (await findUsers(where))[0] ?? null } },
		{ provide: DI.pollsRepository, useValue: { findOneBy: async () => ({ noteId: note.id, choices: ['yes', 'no'], votes: [2, 1], multiple: false, expiresAt: null }) } },
		{ provide: DI.followingsRepository, useValue: { find: async () => [{ followerSharedInbox: 'https://followers.test/inbox', followerInbox: 'https://followers.test/users/follower/inbox' }] } },
		{ provide: UserEntityService, useValue: { isRemoteUser: isRemote, isLocalUser: (candidate: User) => !isRemote(candidate) } },
		{ provide: QueueService, useValue: { deliver: (_: unknown, activity: Update, to: string) => { deliveries.push({ activity, to }); } } },
		{ provide: RelayService, useValue: { deliverToRelays: async (_: unknown, activity: Update) => { deliveries.push({ activity, to: 'relays' }); } } },
		{ provide: ApMfmService, useValue: { getNoteHtml: ({ text }: Note) => text } },
	] }).useMocker(() => ({})).compile();
	await module.get(PollService).deliverQuestionUpdate(note.id);
	await nextTurn();
	return { deliveries, recipients: deliveries.map(({ to }) => to).sort() };
}

describe('The update of a local poll', () => {
	it('carries the current votes of a public poll to followers and relays', async () => {
		const { deliveries, recipients } = await deliverUpdate();
		expect(recipients).toEqual(['https://followers.test/inbox', 'relays']);
		for (const { activity } of deliveries) {
			expect(activity).toMatchObject({
				type: 'Update', actor: 'https://local.test/users/author', to: [PUBLIC],
				object: { id: 'https://local.test/notes/poll', type: 'Question', to: [PUBLIC], cc: [followers], oneOf: [{ name: 'yes', replies: { totalItems: 2 } }, { name: 'no', replies: { totalItems: 1 } }] },
			});
		}
	});
	it.each(['home', 'followers'] as const)('reaches the followers of a poll for %s', async visibility => {
		expect((await deliverUpdate({ visibility })).recipients).toContain('https://followers.test/inbox');
	});
	it('reaches whom a public poll mentions, replies to and quotes', async () => {
		const { deliveries, recipients } = await deliverUpdate({ mentions: ['mentioned', 'local'], replyId: 'reply', replyUserId: 'replied', renoteId: 'renote', renoteUserId: 'quoted' });
		expect(recipients).toEqual(['https://followers.test/inbox', 'https://mentioned.test/users/mentioned/inbox', 'https://quoted.test/users/quoted/inbox', 'https://replied.test/users/replied/inbox', 'relays']);
		for (const { activity } of deliveries) expect(activity).toMatchObject({ to: [PUBLIC], cc: [followers, 'https://mentioned.test/users/mentioned'] });
	});
	it('is not delivered for the poll of a remote user', async () => {
		expect((await deliverUpdate({ userId: 'mentioned' })).recipients).toEqual([]);
	});
	it('fails when its author is gone', async () => {
		await expect(deliverUpdate({ userId: 'missing' })).rejects.toThrow('note not found');
	});
});
