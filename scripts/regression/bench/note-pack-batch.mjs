// Real API latency and SQL query-count benchmark for batched NoteEntityService.packMany,
// DriveFileEntityService.packMany, NotificationEntityService.packMany,
// NoteFavoriteEntityService.packMany, and NoteReactionEntityService.packMany.
//
// Seeds 100,000 users, 500,000 notes (30% attachments with 1-4 files, 20% followers-only,
// 10% polls, 10% channel notes, 25% renotes including renote-of-renote, 10% replies),
// 200,000 notifications (mix of note/follow/app types), favorites, reactions, and drive files,
// then measures warm API median latency (11 runs after 3 warmups), exact SQL query count
// (via probe-hooks x-regression-request), and SHA-256 response digests across key endpoints.
//
// Usage (maintenance-env only, after node scripts/regression/build.mjs):
//   node scripts/regression/bench/note-pack-batch.mjs [--output <name>]
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fixture } from '../harness.mjs';

const outArgIndex = process.argv.indexOf('--output');
const outputName = outArgIndex !== -1 && process.argv[outArgIndex + 1]
	? process.argv[outArgIndex + 1]
	: 'bench-note-pack-batch';

const f = await fixture({ output: outputName });
const out = [];
const summary = [];
const q = async (sql, params) => (await f.db.query(sql, params)).rows;
const token = k => `bt${String(k).padStart(3, '0')}`.padEnd(16, '0');
const userId = k => `u${String(k).padStart(9, '0')}`;
const noteId = k => `n${String(k).padStart(9, '0')}`;

const call = async (endpoint, params, k = null, requestTag = null) => {
	const body = k == null ? params : { ...params, i: token(k) };
	const headers = { 'content-type': 'application/json' };
	if (requestTag != null) headers['x-regression-request'] = requestTag;
	const response = await fetch(`${f.base}/api/${endpoint}`, {
		method: 'POST',
		headers,
		body: JSON.stringify(body),
	});
	return { status: response.status, body: await response.json() };
};

// Normalize the fixture's ephemeral port so before/after digests across runs match byte-for-byte.
const normalizeBody = (value) => {
	const text = JSON.stringify(value).replaceAll(f.base, '<BASE>');
	return createHash('sha256').update(text).digest('hex').slice(0, 16);
};

const TOTAL_USERS = 100_000;
const REMOTE_HOSTS = 200;
const TOTAL_NOTES = 500_000;
const TOTAL_NOTIFICATIONS = 200_000;
const TOTAL_CHANNELS = 20;
const TOTAL_ATTACHMENTS = 100_000;

// Consistent host assignment expression shared between user, drive_file, and note inserts.
const hostExpr = col => `CASE
	WHEN (${col}) <= 10 THEN NULL
	WHEN (${col}) <= 60 THEN CASE WHEN (${col}) % 2 = 0 THEN NULL ELSE 'h' || (1 + ((${col}) % ${REMOTE_HOSTS})) || '.example' END
	WHEN (${col}) % 5 = 0 THEN NULL
	ELSE 'h' || (1 + ((${col}) % ${REMOTE_HOSTS})) || '.example'
END`;

try {
	await q(`SET session_replication_role = replica`);
	await q(`SET maintenance_work_mem = '512MB'`);
	console.time('load');

	// Seed 200 remote instances so remote user packing resolves instance metadata.
	await q(`INSERT INTO instance (id, "caughtAt", host, "lastCommunicatedAt", name, "softwareName", "softwareVersion")
		SELECT 'in' || lpad(h::text, 8, '0'),
		       '2021-01-01'::timestamptz,
		       'h' || h || '.example',
		       '2025-01-01'::timestamptz,
		       'Bench Instance ' || h,
		       'misskey',
		       '12.0.0'
		FROM generate_series(1, ${REMOTE_HOSTS}) h`);

	// Seed 5 present local custom emojis; notes, reactions, and users also reference missing
	// emoji names to exercise both positive and negative CustomEmojiService cache paths.
	await q(`INSERT INTO emoji (id, "updatedAt", name, host, "originalUrl", "publicUrl", type)
		SELECT 'em' || lpad(e::text, 8, '0'),
		       '2022-01-01'::timestamptz,
		       'bench_em_' || e,
		       NULL,
		       'https://files.example/emoji-' || e || '.png',
		       'https://files.example/emoji-' || e || '.png',
		       'image/png'
		FROM generate_series(1, 5) e`);

	// Seed 100,000 users:
	//   - u1: local admin & signed-in benchmark viewer
	//   - u2..u10: local accounts with tokens (u2 has publicReactions = true)
	//   - u11..u60: 50 followed users of u1 (even local, odd remote; u12 is local author for users/notes)
	//   - u61..u100000: 20% local, 80% remote across 200 hosts
	//   - 50% (even k) have avatars and banners
	//   - u11..u20 carry both a present and a missing custom emoji in user.emojis
	await q(`INSERT INTO "user" (
			id, "createdAt", "updatedAt", username, "usernameLower", name, host, token,
			"isAdmin", "isExplorable", "avatarId", "bannerId", emojis,
			"followersCount", "followingCount", "notesCount"
		)
		SELECT 'u' || lpad(k::text, 9, '0'),
		       '2020-01-01'::timestamptz + k * interval '1 min',
		       '2025-01-01'::timestamptz + k * interval '5 s',
		       'bench' || k,
		       'bench' || k,
		       'Bench User ' || k,
		       ${hostExpr('k')},
		       CASE WHEN k <= 10 THEN rpad('bt' || lpad(k::text, 3, '0'), 16, '0') END,
		       k = 1,
		       true,
		       CASE WHEN k % 2 = 0 THEN 'av' || lpad(k::text, 8, '0') END,
		       CASE WHEN k % 2 = 0 THEN 'bn' || lpad(k::text, 8, '0') END,
		       CASE WHEN k BETWEEN 11 AND 20 THEN ARRAY['bench_em_1', 'bench_missing_user_em']::varchar[] ELSE '{}'::varchar[] END,
		       (k * 17) % 500,
		       (k * 13) % 200,
		       (k * 7) % 100
		FROM generate_series(1, ${TOTAL_USERS}) k`);

	await q(`INSERT INTO user_profile ("userId", "userHost", "publicReactions")
		SELECT id, host, (id = '${userId(2)}')
		FROM "user"
		WHERE id LIKE 'u%'`);

	// u1 follows u11..u60 (50 users: 25 local, 25 remote).
	await q(`INSERT INTO following (id, "createdAt", "followerId", "followeeId", "followerHost", "followeeHost")
		SELECT 'fl' || lpad(j::text, 8, '0'),
		       '2022-01-01'::timestamptz + j * interval '1 s',
		       '${userId(1)}',
		       'u' || lpad((10 + j)::text, 9, '0'),
		       NULL,
		       ${hostExpr('10 + j')}
		FROM generate_series(1, 50) j`);

	// Seed 20 channels.
	await q(`INSERT INTO channel (id, "createdAt", "userId", name, description)
		SELECT 'ch' || lpad(c::text, 8, '0'),
		       '2022-01-01'::timestamptz + c * interval '1 hour',
		       'u' || lpad((1 + (c % 10))::text, 9, '0'),
		       'Bench Channel ' || c,
		       'Benchmark channel #' || c
		FROM generate_series(1, ${TOTAL_CHANNELS}) c`);

	// Seed 10 drive folders for admin/drive/files (detail: true).
	await q(`INSERT INTO drive_folder (id, "createdAt", name, "userId")
		SELECT 'df' || lpad(d::text, 8, '0'),
		       '2022-01-01'::timestamptz + d * interval '1 hour',
		       'Bench Folder ' || d,
		       'u' || lpad(d::text, 9, '0')
		FROM generate_series(1, 10) d`);

	// Seed avatars and banners for even-numbered users (50,000 avatars + 50,000 banners).
	await q(`INSERT INTO drive_file (
			id, "createdAt", "userId", "userHost", md5, name, type, size, blurhash, "storedInternal", url
		)
		SELECT 'av' || lpad(k::text, 8, '0'),
		       '2021-01-01'::timestamptz,
		       'u' || lpad(k::text, 9, '0'),
		       ${hostExpr('k')},
		       md5('av-' || k),
		       'avatar-' || k || '.png',
		       'image/png',
		       12345,
		       'LEHV6nWB2yk8pyo0adR*.7kCMdnj',
		       false,
		       'https://files.example/av-' || k || '.png'
		FROM generate_series(2, ${TOTAL_USERS}, 2) k`);

	await q(`INSERT INTO drive_file (
			id, "createdAt", "userId", "userHost", md5, name, type, size, blurhash, "storedInternal", url
		)
		SELECT 'bn' || lpad(k::text, 8, '0'),
		       '2021-01-01'::timestamptz,
		       'u' || lpad(k::text, 9, '0'),
		       ${hostExpr('k')},
		       md5('bn-' || k),
		       'banner-' || k || '.png',
		       'image/png',
		       23456,
		       'LEHV6nWB2yk8pyo0adR*.7kCMdnj',
		       false,
		       'https://files.example/bn-' || k || '.png'
		FROM generate_series(2, ${TOTAL_USERS}, 2) k`);

	// Seed 100,000 attachment drive files (newest IDs 'zt...' sort at top of admin/drive/files,
	// with 50% in folders and diverse owners across u1..u200).
	await q(`INSERT INTO drive_file (
			id, "createdAt", "userId", "userHost", md5, name, type, size, blurhash, "storedInternal", url, "folderId"
		)
		SELECT 'zt' || lpad(k::text, 8, '0'),
		       '2024-01-01'::timestamptz + k * interval '1 s',
		       'u' || lpad((1 + (k % 200))::text, 9, '0'),
		       ${hostExpr('1 + (k % 200)')},
		       md5('zt-' || k),
		       'attachment-' || k || '.png',
		       'image/png',
		       4096 + (k % 50000),
		       'LEHV6nWB2yk8pyo0adR*.7kCMdnj',
		       false,
		       'https://files.example/zt-' || k || '.png',
		       CASE WHEN k % 2 = 0 THEN 'df' || lpad((1 + (k % 10))::text, 8, '0') END
		FROM generate_series(1, ${TOTAL_ATTACHMENTS}) k`);

	// Seed 500,000 notes in 4 deterministic bands:
	//   Band 1 (1..498,000): background notes across 100k users (30% 1-4 files, 20% followers-only,
	//     10% polls, 10% channels, 25% renotes, 10% replies).
	//   Band 2 (498,001..499,000): 1,000 rich base notes by u1..u60 (targets for replies & renotes).
	//   Band 3 (499,001..499,500): 500 renotes of Band 2 notes by u1..u60 (targets for renote-of-renotes).
	//   Band 4 (499,501..500,000): 500 newest rich notes seen by timelines, users/notes (u12),
	//     i/favorites, users/reactions, and i/notifications, with:
	//     - 30% attachments (1-4 files, plus 1 note with a missing file ID)
	//     - 20% followers-only (both followed and unfollowed authors)
	//     - 10% polls (single & multiple choice)
	//     - 10% channel notes
	//     - 25% renotes (half Band 2, half Band 3 -> renote-of-renote)
	//     - 10% replies to Band 2
	await q(`INSERT INTO note (
			id, "createdAt", "userId", "userHost", visibility, text,
			"fileIds", "attachedFileTypes", "hasPoll", "channelId",
			"replyId", "renoteId", emojis, reactions
		)
		SELECT 'n' || lpad(k::text, 9, '0'),
		       '2022-01-01'::timestamptz + k * interval '2 s',
		       'u' || lpad(author_k::text, 9, '0'),
		       ${hostExpr('author_k')},
		       CASE
		           WHEN k <= 498000 THEN CASE WHEN k % 5 = 0 THEN 'followers' ELSE 'public' END
		           WHEN k <= 499000 THEN CASE WHEN (k - 498000) % 5 = 0 THEN 'followers' ELSE 'public' END
		           WHEN k <= 499500 THEN 'public'
		           ELSE CASE WHEN (k - 499500) % 5 = 1 THEN 'followers' ELSE 'public' END
		       END::note_visibility_enum,
		       CASE
		           WHEN k > 499000 AND k <= 499500 AND (k - 499000) % 2 = 1 THEN NULL
		           WHEN k > 499500 AND (k - 499500) % 8 = 0 THEN NULL
		           ELSE 'Bench note #' || k
		       END,
		       CASE
		           WHEN k = 499995 THEN ARRAY['zt' || lpad((1 + (k % ${TOTAL_ATTACHMENTS}))::text, 8, '0'), 'zt99999999']::varchar[]
		           WHEN (k <= 499000 AND k % 10 < 3) OR (k > 499500 AND (k - 499500) % 10 IN (0, 2, 5)) THEN
		               CASE (k % 4)
		                   WHEN 0 THEN ARRAY[
		                       'zt' || lpad((1 + (k % ${TOTAL_ATTACHMENTS}))::text, 8, '0')
		                   ]::varchar[]
		                   WHEN 1 THEN ARRAY[
		                       'zt' || lpad((1 + (k % ${TOTAL_ATTACHMENTS}))::text, 8, '0'),
		                       'zt' || lpad((1 + ((k + 1) % ${TOTAL_ATTACHMENTS}))::text, 8, '0')
		                   ]::varchar[]
		                   WHEN 2 THEN ARRAY[
		                       'zt' || lpad((1 + (k % ${TOTAL_ATTACHMENTS}))::text, 8, '0'),
		                       'zt' || lpad((1 + ((k + 1) % ${TOTAL_ATTACHMENTS}))::text, 8, '0'),
		                       'zt' || lpad((1 + ((k + 2) % ${TOTAL_ATTACHMENTS}))::text, 8, '0')
		                   ]::varchar[]
		                   ELSE ARRAY[
		                       'zt' || lpad((1 + (k % ${TOTAL_ATTACHMENTS}))::text, 8, '0'),
		                       'zt' || lpad((1 + ((k + 1) % ${TOTAL_ATTACHMENTS}))::text, 8, '0'),
		                       'zt' || lpad((1 + ((k + 2) % ${TOTAL_ATTACHMENTS}))::text, 8, '0'),
		                       'zt' || lpad((1 + ((k + 3) % ${TOTAL_ATTACHMENTS}))::text, 8, '0')
		                   ]::varchar[]
		               END
		           ELSE '{}'::varchar[]
		       END,
		       CASE
		           WHEN k = 499995 OR (k <= 499000 AND k % 10 < 3) OR (k > 499500 AND (k - 499500) % 10 IN (0, 2, 5))
		               THEN ARRAY['image/png']::varchar[]
		           ELSE '{}'::varchar[]
		       END,
		       CASE
		           WHEN k <= 499000 THEN (k % 10 = 7)
		           WHEN k <= 499500 THEN false
		           ELSE ((k - 499500) % 10 = 3)
		       END,
		       CASE
		           WHEN k <= 499000 AND k % 10 = 4 THEN 'ch' || lpad((1 + (k % ${TOTAL_CHANNELS}))::text, 8, '0')
		           WHEN k > 499500 AND (k - 499500) % 10 = 4 THEN 'ch' || lpad((1 + ((k - 499500) % ${TOTAL_CHANNELS}))::text, 8, '0')
		           ELSE NULL
		       END,
		       CASE
		           WHEN k > 1000 AND k <= 498000 AND k % 10 = 3 THEN 'n' || lpad((1 + (k % 1000))::text, 9, '0')
		           WHEN k > 499500 AND (k - 499500) % 10 = 6 THEN 'n' || lpad((498001 + ((k - 499500) % 500))::text, 9, '0')
		           ELSE NULL
		       END,
		       CASE
		           WHEN k > 1000 AND k <= 498000 AND k % 4 = 0 THEN 'n' || lpad((1 + (k % 1000))::text, 9, '0')
		           WHEN k > 499000 AND k <= 499500 THEN 'n' || lpad((498000 + (k - 499000))::text, 9, '0')
		           WHEN k > 499500 AND (k - 499500) % 8 = 0 THEN 'n' || lpad((498001 + ((k - 499500) % 500))::text, 9, '0')
		           WHEN k > 499500 AND (k - 499500) % 8 = 4 THEN 'n' || lpad((499001 + ((k - 499500) % 500))::text, 9, '0')
		           ELSE NULL
		       END,
		       CASE
		           WHEN k > 498000 AND k % 5 = 0 THEN ARRAY['bench_em_' || (1 + (k % 5)), 'bench_missing_em']::varchar[]
		           ELSE '{}'::varchar[]
		       END,
		       CASE
		           WHEN k > 499500 AND k % 4 = 1 THEN '{"👍": 1, ":bench_em_1:": 1, ":bench_missing_react:": 1}'::jsonb
		           WHEN k > 499500 THEN '{"👍": 1}'::jsonb
		           ELSE '{}'::jsonb
		       END
		FROM (
			SELECT k,
			       CASE
			           WHEN k <= 498000 THEN 1 + ((k::bigint * 7919) % ${TOTAL_USERS})::integer
			           WHEN k <= 499000 THEN 1 + ((k - 498000) % 60)
			           WHEN k <= 499500 THEN 1 + ((k - 499000) % 60)
			           -- Moduli 3 and 7 are coprime with 5, 8, and 10 so u12 (users/notes) and
			           -- unfollowed authors evenly cover attachments, followers-only, polls,
			           -- channels, replies, and renotes.
			           WHEN (k - 499500) % 3 = 0 THEN 12
			           WHEN (k - 499500) % 7 = 0 THEN 101 + ((k - 499500) % 50)
			           ELSE 11 + ((k - 499500) % 50)
			       END AS author_k
			FROM generate_series(1, ${TOTAL_NOTES}) k
		) s`);

	// Seed a poll row for every note with hasPoll = true (guaranteed 1:1 with note.hasPoll).
	await q(`INSERT INTO poll ("noteId", "expiresAt", multiple, choices, votes, "noteVisibility", "userId", "userHost")
		SELECT id,
		       '2030-01-01'::timestamptz,
		       (substring(id from 2)::integer % 20 < 10),
		       ARRAY['Choice A', 'Choice B', 'Choice C']::varchar[],
		       ARRAY[5, 3, 2]::integer[],
		       visibility::text::poll_notevisibility_enum,
		       "userId",
		       "userHost"
		FROM note
		WHERE "hasPoll" = true`);

	// Seed poll votes for viewer u1 on half of the Band 2 and Band 4 polls
	// (1 choice on single-choice polls, 2 choices on multiple-choice polls).
	await q(`INSERT INTO poll_vote (id, "createdAt", "userId", "noteId", choice)
		SELECT 'pv' || lpad((row_number() OVER (ORDER BY p."noteId", c))::text, 8, '0'),
		       '2025-01-01'::timestamptz,
		       '${userId(1)}',
		       p."noteId",
		       c
		FROM poll p,
		     LATERAL generate_series(0, CASE WHEN p.multiple THEN 1 ELSE 0 END) c
		WHERE p."noteId" >= '${noteId(498001)}'
		  AND (substring(p."noteId" from 2)::integer % 2 = 1)`);

	// Seed 150 favorites for u1 on the newest Band 4 notes (for i/favorites).
	await q(`INSERT INTO note_favorite (id, "createdAt", "userId", "noteId")
		SELECT 'fv' || lpad(j::text, 8, '0'),
		       '2025-02-01'::timestamptz + j * interval '1 s',
		       '${userId(1)}',
		       'n' || lpad((499850 + j)::text, 9, '0')
		FROM generate_series(1, 150) j`);

	// Seed reactions:
	//   - 150 reactions by u2 on Band 4 notes (for users/reactions of u2)
	//   - 100 reactions by u1 across Band 2 (targets of renotes), Band 3 (renotes), and Band 4 (top-level)
	//     to exercise myReaction on top-level notes, renotes, and renote-of-renotes
	//   - 100 reactions by u11..u110 on n000499990 (for notes/reactions)
	await q(`INSERT INTO note_reaction (id, "createdAt", "userId", "noteId", reaction)
		SELECT 'ra' || lpad(j::text, 8, '0'),
		       '2025-02-01'::timestamptz + j * interval '1 s',
		       '${userId(2)}',
		       'n' || lpad((499850 + j)::text, 9, '0'),
		       '👍'
		FROM generate_series(1, 150) j`);

	await q(`INSERT INTO note_reaction (id, "createdAt", "userId", "noteId", reaction)
		SELECT 'rb' || lpad(row_number() OVER ()::text, 8, '0'),
		       '2025-02-02'::timestamptz,
		       '${userId(1)}',
		       nid,
		       '❤'
		FROM (
			SELECT 'n' || lpad((498000 + j)::text, 9, '0') AS nid FROM generate_series(1, 50) j
			UNION ALL
			SELECT 'n' || lpad((499000 + j)::text, 9, '0') AS nid FROM generate_series(1, 25) j
			UNION ALL
			SELECT 'n' || lpad((499975 + j)::text, 9, '0') AS nid FROM generate_series(1, 25) j
		) s
		ON CONFLICT DO NOTHING`);

	await q(`INSERT INTO note_reaction (id, "createdAt", "userId", "noteId", reaction)
		SELECT 'rc' || lpad(j::text, 8, '0'),
		       '2025-02-03'::timestamptz + j * interval '1 s',
		       'u' || lpad((10 + j)::text, 9, '0'),
		       '${noteId(499990)}',
		       '🎉'
		FROM generate_series(1, 100) j
		ON CONFLICT DO NOTHING`);

	// Seed 5 access tokens for app notifications.
	await q(`INSERT INTO access_token (id, "createdAt", token, hash, "userId", name, "iconUrl")
		SELECT 'tk' || lpad(t::text, 8, '0'),
		       '2024-01-01'::timestamptz,
		       'app-token-' || t,
		       md5('app-token-' || t),
		       '${userId(1)}',
		       'Bench App ' || t,
		       'https://files.example/app-' || t || '.png'
		FROM generate_series(1, 5) t`);

	// Seed 200,000 notifications:
	//   - 1..199,500: background follow notifications across general users
	//   - 199,501..200,000: 500 newest mixed notifications for u1 (mention, reply, renote,
	//     quote, reaction, pollVote, pollEnded, follow, app) pointing to rich Band 4 notes
	await q(`INSERT INTO notification (
			id, "createdAt", "notifieeId", "notifierId", type, "isRead",
			"noteId", reaction, choice, "customBody", "appAccessTokenId"
		)
		SELECT 'nt' || lpad(i::text, 8, '0'),
		       '2024-01-01'::timestamptz + i * interval '2 s',
		       'u' || lpad((11 + (i % (${TOTAL_USERS} - 10)))::text, 9, '0'),
		       'u' || lpad((11 + ((i::bigint * 7919) % (${TOTAL_USERS} - 10)))::text, 9, '0'),
		       'follow'::notification_type_enum,
		       true,
		       NULL,
		       NULL,
		       NULL,
		       NULL,
		       NULL
		FROM generate_series(1, ${TOTAL_NOTIFICATIONS - 500}) i`);

	await q(`INSERT INTO notification (
			id, "createdAt", "notifieeId", "notifierId", type, "isRead",
			"noteId", reaction, choice, "customBody", "appAccessTokenId"
		)
		SELECT 'nt' || lpad((${TOTAL_NOTIFICATIONS - 500} + j)::text, 8, '0'),
		       '2025-03-01'::timestamptz + j * interval '5 s',
		       '${userId(1)}',
		       CASE
		           WHEN ntype IN ('pollEnded', 'app') THEN NULL
		           ELSE 'u' || lpad((11 + (j % 50))::text, 9, '0')
		       END,
		       ntype::notification_type_enum,
		       true,
		       CASE
		           WHEN ntype IN ('mention', 'reply', 'renote', 'quote', 'reaction')
		               THEN 'n' || lpad((499750 + (j % 250))::text, 9, '0')
		           WHEN ntype IN ('pollVote', 'pollEnded')
		               THEN 'n' || lpad((499503 + ((j % 45) * 10))::text, 9, '0')
		           ELSE NULL
		       END,
		       CASE WHEN ntype = 'reaction' THEN '👍' ELSE NULL END,
		       CASE WHEN ntype = 'pollVote' THEN 0 ELSE NULL END,
		       CASE WHEN ntype = 'app' THEN 'Bench app notice #' || j ELSE NULL END,
		       CASE WHEN ntype = 'app' THEN 'tk' || lpad((1 + (j % 5))::text, 8, '0') ELSE NULL END
		FROM (
			SELECT j,
			       (ARRAY['mention', 'reply', 'renote', 'quote', 'reaction', 'pollVote', 'pollEnded', 'follow', 'app'])[1 + (j % 9)] AS ntype
			FROM generate_series(1, 500) j
		) s`);

	await q(`RESET session_replication_role`);
	await q(`VACUUM (ANALYZE) "user", user_profile, following, channel, drive_folder, drive_file, emoji, note, poll, poll_vote, note_favorite, note_reaction, access_token, notification, instance`);
	console.timeEnd('load');

	const cases = [
		['notes/timeline (limit=30)', 'notes/timeline', { limit: 30 }, 1],
		['notes/timeline (limit=100)', 'notes/timeline', { limit: 100 }, 1],
		['notes/hybrid-timeline (limit=30)', 'notes/hybrid-timeline', { limit: 30 }, 1],
		['notes/hybrid-timeline (limit=100)', 'notes/hybrid-timeline', { limit: 100 }, 1],
		['notes/local-timeline (limit=30)', 'notes/local-timeline', { limit: 30 }, 1],
		['notes/local-timeline (limit=100)', 'notes/local-timeline', { limit: 100 }, 1],
		['users/notes (limit=30, u12)', 'users/notes', { userId: userId(12), limit: 30 }, 1],
		['users/notes (limit=100, u12)', 'users/notes', { userId: userId(12), limit: 100 }, 1],
		['i/notifications (limit=30)', 'i/notifications', { limit: 30, markAsRead: false }, 1],
		['i/notifications (limit=100)', 'i/notifications', { limit: 100, markAsRead: false }, 1],
		['i/favorites (limit=30)', 'i/favorites', { limit: 30 }, 1],
		['i/favorites (limit=100)', 'i/favorites', { limit: 100 }, 1],
		['users/reactions (limit=30, u2)', 'users/reactions', { userId: userId(2), limit: 30 }, 1],
		['users/reactions (limit=100, u2)', 'users/reactions', { userId: userId(2), limit: 100 }, 1],
		['notes/reactions (limit=100)', 'notes/reactions', { noteId: noteId(499990), limit: 100 }, 1],
		['admin/drive/files (limit=100)', 'admin/drive/files', { limit: 100, origin: 'combined' }, 1],
	];

	out.push('# Note, DriveFile, Notification & Reaction Pack Batching Benchmark\n');
	out.push(`Dataset: ${TOTAL_USERS.toLocaleString()} users, ${TOTAL_NOTES.toLocaleString()} notes (30% attachments 1-4 files, 20% followers-only, 10% polls, 10% channel notes, 25% renotes incl. renote-of-renote, 10% replies), ${TOTAL_NOTIFICATIONS.toLocaleString()} notifications, ${TOTAL_ATTACHMENTS.toLocaleString()} attachments.\n`);
	out.push('| case | status | rows | queries (warm) | median ms | min ms | runs | digest |');
	out.push('| --- | ---: | ---: | ---: | ---: | ---: | ---: | --- |');

	let tagCounter = 0;
	for (const [label, endpoint, params, k] of cases) {
		// Probe + warm caches (instance cache, emoji cache, PG shared buffers).
		const t0 = performance.now();
		const first = await call(endpoint, params, k);
		const probeMs = performance.now() - t0;
		assert.equal(first.status, 200, `${label}: HTTP ${first.status}: ${JSON.stringify(first.body).slice(0, 300)}`);
		await f.idle();

		const warmups = probeMs >= 500 ? 1 : 3;
		const runs = probeMs >= 500 ? 5 : 11;
		for (let i = 0; i < warmups; i++) {
			const res = await call(endpoint, params, k);
			assert.equal(res.status, 200, `${label} warmup ${i}: HTTP ${res.status}`);
		}
		await f.idle();

		// Measure exact SQL query count on a warm request.
		const tag = `bench-${++tagCounter}`;
		const counted = await call(endpoint, params, k, tag);
		await f.idle();
		assert.equal(counted.status, 200, `${label} counted: HTTP ${counted.status}`);
		const queryCount = await f.queries(tag);

		// Measure steady-state API latency.
		const times = [];
		let last = counted;
		for (let i = 0; i < runs; i++) {
			const start = performance.now();
			last = await call(endpoint, params, k);
			times.push(performance.now() - start);
			assert.equal(last.status, 200, `${label} run ${i}: HTTP ${last.status}`);
		}
		await f.idle();
		times.sort((a, b) => a - b);
		const medianMs = times[Math.floor(runs / 2)];
		const minMs = times[0];
		const rowCount = Array.isArray(last.body) ? last.body.length : 1;
		const digest = normalizeBody(last.body);

		out.push(`| ${label} | ${last.status} | ${rowCount} | ${queryCount} | ${medianMs.toFixed(1)} | ${minMs.toFixed(1)} | ${runs} | \`${digest}\` |`);
		summary.push({ label, endpoint, status: last.status, rows: rowCount, queries: queryCount, medianMs: Number(medianMs.toFixed(2)), minMs: Number(minMs.toFixed(2)), runs, digest });
	}

	await writeFile(resolve(f.output, 'report.md'), out.join('\n') + '\n');
	await writeFile(resolve(f.output, 'summary.json'), JSON.stringify(summary, null, 2) + '\n');
	console.log(out.join('\n'));
} finally {
	await f.stop();
}
