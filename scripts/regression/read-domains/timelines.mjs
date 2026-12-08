/**
 * Timelines and the other note lists the base seed was built for: home,
 * hybrid, list, local, global, user, channel, tag, antenna and mention reads.
 */
const timelineFlags = { includeMyRenotes: true, includeRenotedMyNotes: true, includeLocalRenotes: true, withFiles: false };
const fileTypes = [
	{ label: 'fileType=image/png', params: { fileType: ['image/png'] } },
	{ label: 'fileType=image/png excludeNsfw', params: { fileType: ['image/png'], excludeNsfw: true } },
	// Plain text cannot be sniffed, so the text attachment is typed application/octet-stream.
	{ label: 'fileType=image/png,application/octet-stream', params: { fileType: ['image/png', 'application/octet-stream'] } },
];
// reply, renote and poll default to null (no filter), so both values are extras.
const tagFilters = ['reply', 'renote', 'poll'].flatMap(flag => [true, false].map(value => ({ label: `${flag}=${value}`, params: { [flag]: value } })));

const specs = ({ users, channels, lists, antennas }) => [
	{ endpoint: 'notes/timeline', viewers: ['viewer', 'viewer2', 'stranger', 'lonely'], flags: timelineFlags },
	{ endpoint: 'notes/hybrid-timeline', viewers: ['viewer', 'viewer2', 'stranger', 'lonely'], flags: timelineFlags },
	...Object.entries(lists).map(([owner, list]) => ({ endpoint: 'notes/user-list-timeline', label: `of ${owner} list`, params: { listId: list.id }, viewers: [owner], flags: timelineFlags })),
	{ endpoint: 'notes/local-timeline', viewers: ['viewer', 'stranger', null], flags: { withFiles: false, excludeNsfw: false }, extra: fileTypes },
	{ endpoint: 'notes/global-timeline', viewers: ['viewer', 'stranger', null], flags: { withFiles: false } },
	{ endpoint: 'users/notes', label: 'of followee', params: { userId: users.followee.id }, viewers: ['viewer', 'stranger', null], flags: { includeReplies: true, includeMyRenotes: true, withFiles: false, excludeNsfw: false }, extra: fileTypes },
	...['stranger', 'muted', 'blocker', 'viewer', 'locked', 'suspended', 'remote'].map(target => ({ endpoint: 'users/notes', label: `of ${target}`, params: { userId: users[target].id }, viewers: ['viewer', 'stranger', null] })),
	...Object.entries(channels).map(([name, channel]) => ({ endpoint: 'channels/timeline', label: `of ${name} channel`, params: { channelId: channel.id }, viewers: ['viewer', 'stranger', null] })),
	{ endpoint: 'notes/search-by-tag', label: 'of matrix', params: { tag: 'matrix' }, viewers: ['viewer', null], dates: false, flags: { withFiles: false }, extra: tagFilters },
	// Reads that mark notes as read go last so they cannot affect earlier cases. Their query counts are not
	// recorded: marking re-checks antennas through AntennaService's 5-minute block cache, which expires by the clock.
	...Object.entries(antennas).map(([name, antenna]) => ({ endpoint: 'antennas/notes', label: `of ${name} antenna`, params: { antennaId: antenna.id }, viewers: [name === 'viewer2' ? 'viewer2' : 'viewer'], settle: true, countQueries: false })),
	{ endpoint: 'notes/mentions', viewers: ['viewer'], dates: false, flags: { following: false }, extra: ['specified', 'followers'].map(visibility => ({ label: `visibility=${visibility}`, params: { visibility } })), settle: true, countQueries: false },
];

// Lists that are expected to be too short for cursor cases. Anything else
// shorter than four rows fails, so a seed shape cannot silently stop paging.
const expectedShort = [
	// lonely follows nobody and has not posted; stranger follows nobody and posted one image.
	'notes/timeline as stranger withFiles=true',
	...['flags default', 'includeMyRenotes=false', 'includeRenotedMyNotes=false', 'includeLocalRenotes=false', 'withFiles=true', 'all false'].map(flags => `notes/timeline as lonely ${flags}`),
	// Blocking, locked, suspended and remote authors and the unfollowed channel show few notes.
	...['viewer', 'stranger', 'anonymous'].flatMap(viewer => [`users/notes of suspended as ${viewer} flags default`, `users/notes of remote as ${viewer} flags default`, `channels/timeline of unfollowed channel as ${viewer} flags default`]),
	// blocker blocks viewer; the notes domain gives blocker enough notes for the others.
	'users/notes of blocker as viewer flags default',
	'users/notes of locked as stranger flags default', 'users/notes of locked as anonymous flags default',
	// Few tagged notes are replies, renotes or polls; few mentions come from followed users or are followers-only.
	'notes/search-by-tag of matrix as viewer reply=true',
	...['viewer', 'anonymous'].flatMap(viewer => ['renote=true', 'poll=true'].map(flags => `notes/search-by-tag of matrix as ${viewer} ${flags}`)),
	'notes/mentions as viewer following=true', 'notes/mentions as viewer visibility=followers',
];

// Flag combinations that change no viewer's list, with the reason. Any other
// combination must change some viewer's list, or its filter is not exercised.
const expectedInert = [
	// The list owners never renote, and only viewer's list holds someone who renotes the owner.
	'notes/user-list-timeline of viewer list includeMyRenotes=false',
	...['includeMyRenotes=false', 'includeRenotedMyNotes=false'].map(flags => `notes/user-list-timeline of viewer2 list ${flags}`),
	// v12 applies excludeNsfw only together with fileType.
	'notes/local-timeline excludeNsfw=true', 'users/notes of followee excludeNsfw=true',
];

// Each seed shape must change what at least one viewer sees; otherwise the
// baseline would record an inert shape as coverage. Includes and excludes are
// paired on viewers that differ by the shape alone.
const expectations = [
	// Word mutes, plain and regular expression.
	['notes/timeline as viewer flags default', { excludes: ['n:followee/muted-word', 'n:followee/regex-muted'], includes: ['n:followee/public'] }],
	['notes/timeline as viewer2 flags default', { includes: ['n:followee/muted-word', 'n:followee/regex-muted'] }],
	// showTimelineReplies: replies to someone else show only for viewer2.
	['notes/timeline as viewer2 flags default', { includes: ['n:followee/reply-to-stranger', 'n:followee/self-reply'] }],
	['notes/timeline as viewer flags default', { excludes: ['n:followee/reply-to-stranger'], includes: ['n:followee/self-reply'] }],
	// Locked accounts: a pending request does not reveal followers-only notes.
	['notes/timeline as viewer2 flags default', { includes: ['n:locked/followers'] }],
	['notes/timeline as viewer flags default', { excludes: ['n:locked/followers'] }],
	['users/notes of locked as viewer flags default', { includes: ['n:locked/public'], excludes: ['n:locked/followers'] }],
	// Channels: viewer2 follows stranger but not the channel.
	['notes/timeline as viewer2 flags default', { includes: ['n:stranger/public'], excludes: ['n:stranger/channel-unfollowed', 'n:stranger/channel-followed-4'] }],
	['notes/timeline as viewer flags default', { includes: ['n:followee/channel-followed'], excludes: ['n:followee/channel-unfollowed'] }],
	// Mute, block and instance mute on the author, the replied author and the renoted author.
	['notes/timeline as viewer flags default', { excludes: ['n:followee/renote-muted', 'n:followee/renote-blocker', 'n:followee/renote-remote-b', 'n:remote-b/public'], includes: ['n:followee/renote-remote', 'n:remote/public'] }],
	['notes/timeline as viewer2 flags default', { includes: ['n:followee/renote-muted', 'n:followee/renote-remote-b', 'n:remote/public'] }],
	['users/notes of followee as viewer flags default', { excludes: ['n:followee/reply-to-muted', 'n:followee/renote-muted', 'n:followee/reply-to-remote-b'], includes: ['n:followee/self-reply'] }],
	['users/notes of followee as stranger flags default', { includes: ['n:followee/reply-to-muted', 'n:followee/renote-muted', 'n:followee/reply-to-remote-b'] }],
	['notes/global-timeline as viewer flags default', { excludes: ['n:remote-b/public'], includes: ['n:remote/public'] }],
	['notes/global-timeline as stranger flags default', { includes: ['n:remote-b/public'] }],
	['notes/hybrid-timeline as viewer flags default', { includes: ['n:remote/public'] }],
	// Renote flags drop pure renotes only.
	['notes/timeline as viewer includeMyRenotes=false', { excludes: ['n:viewer/renote-followee'], includes: ['n:viewer/quote-file-only'] }],
	['notes/timeline as viewer includeRenotedMyNotes=false', { excludes: ['n:followee/renote-viewer'], includes: ['n:followee/quote-viewer-poll-only'] }],
	['notes/timeline as viewer includeLocalRenotes=false', { excludes: ['n:followee/renote-stranger'], includes: ['n:followee/renote-remote'] }],
	// Attachments and the NSFW filter (sensitive file or content warning).
	['notes/local-timeline as stranger withFiles=true', { includes: ['n:followee/text-file', 'n:followee/sensitive', 'n:followee/image', 'n:followee/cw-image'] }],
	['notes/local-timeline as stranger fileType=image/png', { excludes: ['n:followee/text-file'], includes: ['n:followee/sensitive', 'n:followee/cw-image'] }],
	['notes/local-timeline as stranger fileType=image/png excludeNsfw', { excludes: ['n:followee/text-file', 'n:followee/sensitive', 'n:followee/cw-image'], includes: ['n:followee/image'] }],
	['notes/local-timeline as stranger fileType=image/png,application/octet-stream', { includes: ['n:followee/text-file', 'n:followee/image'] }],
	// Lists and antennas are told apart by their own id.
	['notes/user-list-timeline of viewer list as viewer flags default', { includes: ['n:followee/public', 'n:blocked/public', 'n:stranger/public'], excludes: ['n:mutual/public'] }],
	['notes/user-list-timeline of viewer2 list as viewer2 flags default', { includes: ['n:followee/public', 'n:mutual/public'], excludes: ['n:stranger/public'] }],
	// Antennas: keyword or author sources, filtered again for the reader on read.
	['antennas/notes of viewer antenna as viewer flags default', { includes: ['n:followee/public', 'n:stranger/public', 'n:remote/public', 'n:followee/muted-word', 'n:stranger/tagged-reply'], excludes: ['n:muted/public', 'n:blocker/public', 'n:remote-b/public', 'n:followee/reply-to-muted', 'n:followee/reply-to-blocker', 'n:followee/reply-to-remote-b', 'n:followee/specified-matrix'] }],
	['antennas/notes of retargeted antenna as viewer flags default', { includes: ['n:followee/image', 'n:stranger/image'], excludes: ['n:followee/public'] }],
	['antennas/notes of viewer2 antenna as viewer2 flags default', { includes: ['n:followee/public', 'n:followee/home', 'n:followee/followers', 'n:mutual/public'], excludes: ['n:stranger/public', 'n:followee/self-reply', 'n:mutual/followers'] }],
	// Thread mute hides the muted root and replies in muted threads from mentions; deleted notes are gone.
	['notes/mentions as viewer flags default', { includes: ['n:stranger/specified'], excludes: ['n:mutual/reply-in-muted-thread', 'n:mutual/muted-thread-root', 'n:stranger/deleted'] }],
	['notes/mentions as viewer visibility=specified', { includes: ['n:stranger/specified'], excludes: ['n:stranger/mention-viewer-followers'] }],
	// v12 keeps showing notes of accounts suspended after posting.
	['notes/timeline as viewer flags default', { includes: ['n:suspended/public'] }],
	['notes/local-timeline as anonymous flags default', { includes: ['n:suspended/public'] }],
	// Tag search filters.
	['notes/search-by-tag of matrix as viewer reply=true', { includes: ['n:stranger/tagged-reply'], excludes: ['n:followee/public'] }],
	['notes/search-by-tag of matrix as viewer renote=true', { includes: ['n:mutual/tagged-quote'], excludes: ['n:followee/public'] }],
	['notes/search-by-tag of matrix as viewer poll=true', { includes: ['n:mutual/poll'] }],
	['notes/search-by-tag of matrix as viewer reply=false', { includes: ['n:followee/public'], excludes: ['n:stranger/tagged-reply'] }],
];

export default { name: 'timelines', specs, expectedShort, expectedInert, expectations };
