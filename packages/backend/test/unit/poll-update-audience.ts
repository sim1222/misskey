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

describe('The update of a local poll reaches only its audience', () => {
	const mentioned = 'https://mentioned.test/users/mentioned';
	it.each([
		{ visibility: 'home' as const, recipients: ['https://followers.test/inbox', `${mentioned}/inbox`], to: [followers], cc: [PUBLIC, mentioned] },
		{ visibility: 'followers' as const, recipients: ['https://followers.test/inbox', `${mentioned}/inbox`], to: [followers], cc: [mentioned] },
		{ visibility: 'specified' as const, recipients: [`${mentioned}/inbox`], to: [mentioned], cc: [] },
	])('$visibility', async ({ visibility, recipients, to, cc }) => {
		const update = await deliverUpdate({ visibility, visibleUserIds: visibility === 'specified' ? ['mentioned', 'local'] : [], mentions: ['mentioned', 'local'] });
		expect(update.recipients).toEqual(recipients);
		for (const { activity } of update.deliveries) expect(activity).toMatchObject({ to, cc, object: { to, cc } });
	});
	it.each(['public', 'home', 'followers', 'specified'] as const)('local-only %s', async visibility => {
		expect((await deliverUpdate({ visibility, localOnly: true, mentions: ['mentioned'] })).recipients).toEqual([]);
	});
});
