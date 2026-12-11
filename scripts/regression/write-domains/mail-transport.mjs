import { once } from 'node:events';
import net from 'node:net';
import { wireView } from '../smtp-sink.mjs';
import { createTlsFixture } from '../tls-fixture.mjs';

/**
 * How the application talks SMTP. admin/send-email awaits the send, so it
 * shows the message as sent (header lines, MIME parts, transfer encodings),
 * the commands of each connection with their replies, and how a failed send
 * reaches the caller. The connections are recorded for each combination of an
 * SMTP user set or not and a server offering STARTTLS or not and AUTH or not,
 * for each AUTH mechanism list and for smtpSecure. i/update-email does not
 * await its mail, so a failed send there surfaces only as a runtime error. The
 * SMTP servers are sinks on 127.0.0.1 with a certificate from the CA the
 * application trusts, except one with a certificate it does not trust; every
 * sink stays open for the whole run so that no port is reused under another
 * alias. Every user is prefixed with "mt" and every address with "wm-mail".
 *
 * Not covered: a proxy (proxySmtp), connection pooling and timeouts.
 */
const credentials = { user: 'wm-mailer', pass: 'wm mail pass' };
const to = 'wm-mail-to@example.invalid';
const refusals = {
	'wm-mail-gone@example.invalid': { at: 'RCPT', reply: '550 5.1.1 Mailbox unavailable' },
	'wm-mail-busy@example.invalid': { at: 'RCPT', reply: '451 4.3.0 Try again later' },
	'wm-mail-spam@example.invalid': { at: 'message', reply: '554 5.7.1 Message rejected' },
};

// OpenSSL error strings start with the id of the thread that raised them and
// end with the source file and line that raised them, which belong to the
// build; the reason code and text stay.
const withoutBuildDetails = value => JSON.parse(JSON.stringify(value)
	.replace(/\b[0-9A-F]{8,16}(?=:error:)/g, '<thread>')
	.replace(/(:error:[0-9A-F]+:[^"]*?):[^:"]+\.c:\d+:/g, '$1:<openssl-source>:'));
const outcome = (ctx, { status, body }) => ({ status, body: withoutBuildDetails(ctx.errorBody(body)) });

/**
 * A port on 127.0.0.1 that nothing listens on, aliased as smtp-closed-port.
 * Taken right before it is used: once released, the port is free for any
 * listener started later.
 */
async function closedPort(ctx) {
	const server = net.createServer();
	server.listen(0, '127.0.0.1');
	await once(server, 'listening');
	const { port } = server.address();
	await new Promise(done => server.close(done));
	ctx.alias(`127.0.0.1:${port}`, 'smtp-closed-port');
	return { port };
}

async function setup(ctx) {
	const untrusted = await createTlsFixture();
	const untrustedTls = { key: untrusted.keyPem, cert: untrusted.certPem };
	await untrusted.cleanup();
	const auth = { ...credentials };
	const servers = {
		plain: await ctx.smtpSink(),
		starttls: await ctx.smtpSink({ tls: ctx.tls }),
		starttlsAuth: await ctx.smtpSink({ tls: ctx.tls, auth }),
		auth: await ctx.smtpSink({ auth }),
		loginOnly: await ctx.smtpSink({ auth: { ...auth, mechanisms: ['LOGIN'] } }),
		implicitTls: await ctx.smtpSink({ tls: ctx.tls, implicitTls: true, auth }),
		untrusted: await ctx.smtpSink({ tls: untrustedTls, auth }),
		refusing: await ctx.smtpSink({ refuse: refusals }),
	};
	for (const [label, sink] of Object.entries(servers)) ctx.alias(`127.0.0.1:${sink.port}`, `smtp-${label}`);
	return servers;
}

/** The meta settings that send through `server`; credentials only when `login` is given. */
const smtpSettings = (ctx, server, { secure = false, login = null } = {}) => ({
	...ctx.smtpMeta, smtpHost: '127.0.0.1', smtpPort: server.port, smtpSecure: secure, smtpUser: login?.user ?? null, smtpPass: login?.pass ?? null,
});

/**
 * admin/send-email through `server` with the given settings: the response, the
 * connections the server saw (complete, once closed) and the message it kept.
 * A closed port has no connections to show.
 */
async function send(ctx, server, settings, { subject = 'wm mail subject', text = 'wm mail body', address = to, transcripts = true } = {}) {
	return ctx.withMeta(settings, async () => {
		const messageMark = server.messages?.length ?? 0;
		const connectionMark = server.transcripts?.length ?? 0;
		const response = await ctx.call('admin/send-email', { to: address, subject, text }, ctx.seed.users.admin);
		await server.settled?.();
		const message = server.messages?.[messageMark];
		let connections = {};
		if (server.transcripts) {
			const seen = server.transcripts.slice(connectionMark);
			// `transcripts: false` keeps only their number: a TLS handshake read as SMTP commands is random.
			connections = transcripts ? { connections: seen } : { connectionCount: seen.length };
		}
		return {
			response: outcome(ctx, response),
			...connections,
			...(message ? { envelope: message.envelope } : {}),
			kept: server.messages ? server.messages.length - messageMark : null,
			message,
		};
	});
}

const withoutMessage = ({ message, ...result }) => result;

export default {
	name: 'mail-transport',
	setup,
	scenarios(ctx, servers) {
		return [{
			name: 'admin/send-email writes ASCII, non-ASCII and long-line mail',
			run: async () => {
				const results = {};
				for (const [label, subject, text] of [
					['ASCII', 'wm mail ascii', 'wm mail ascii body'],
					['non-ASCII', 'wm メール café ✉', 'wm 本文 — é\nsecond line ✉'],
					['long line', 'wm mail long line', `wm ${'long '.repeat(240)}end`],
					['long non-ASCII subject', `wm 長い件名 ${'複数の encoded-word に分かれる件名 '.repeat(4)}end`, 'wm long subject body'],
				]) {
					const { message, ...result } = await send(ctx, servers.starttls, smtpSettings(ctx, servers.starttls), { subject, text });
					results[label] = { ...result, wire: message ? wireView(message.raw) : null };
				}
				return results;
			},
		}, {
			name: 'admin/send-email with an SMTP user set or not, to servers offering STARTTLS, AUTH, both or neither',
			run: async () => {
				const offers = { neither: servers.plain, starttls: servers.starttls, auth: servers.auth, both: servers.starttlsAuth };
				const results = {};
				for (const [label, login] of [['withoutUser', null], ['withUser', credentials]]) {
					results[label] = {};
					for (const [offer, server] of Object.entries(offers)) {
						results[label][offer] = withoutMessage(await send(ctx, server, smtpSettings(ctx, server, { login })));
					}
				}
				return results;
			},
		}, {
			name: 'admin/send-email with each AUTH mechanism list and with smtpSecure',
			run: async () => ({
				plainAndLogin: withoutMessage(await send(ctx, servers.auth, smtpSettings(ctx, servers.auth, { login: credentials }))),
				loginOnly: withoutMessage(await send(ctx, servers.loginOnly, smtpSettings(ctx, servers.loginOnly, { login: credentials }))),
				smtpSecure: withoutMessage(await send(ctx, servers.implicitTls, smtpSettings(ctx, servers.implicitTls, { secure: true, login: credentials }))),
			}),
		}, {
			name: 'admin/send-email reports a failed send to the caller',
			run: async () => {
				const wrongPassword = { ...credentials, pass: 'wm wrong pass' };
				const closed = await closedPort(ctx);
				return {
					connectionRefused: withoutMessage(await send(ctx, closed, smtpSettings(ctx, closed))),
					wrongPassword: withoutMessage(await send(ctx, servers.auth, smtpSettings(ctx, servers.auth, { login: wrongPassword }))),
					recipientRefusedPermanently: withoutMessage(await send(ctx, servers.refusing, smtpSettings(ctx, servers.refusing), { address: 'wm-mail-gone@example.invalid' })),
					recipientRefusedTemporarily: withoutMessage(await send(ctx, servers.refusing, smtpSettings(ctx, servers.refusing), { address: 'wm-mail-busy@example.invalid' })),
					messageRefused: withoutMessage(await send(ctx, servers.refusing, smtpSettings(ctx, servers.refusing), { address: 'wm-mail-spam@example.invalid' })),
					untrustedCertificate: withoutMessage(await send(ctx, servers.untrusted, smtpSettings(ctx, servers.untrusted, { login: credentials }))),
					implicitTlsToPlainServer: withoutMessage(await send(ctx, servers.auth, smtpSettings(ctx, servers.auth, { secure: true, login: credentials }), { transcripts: false })),
				};
			},
		}, {
			name: 'i/update-email answers before its mail fails to send',
			run: async () => {
				const user = await ctx.signup('mtupdate');
				const closed = await closedPort(ctx);
				return ctx.withMeta(smtpSettings(ctx, closed), async () => {
					const mark = await ctx.runtimeErrors.snapshot();
					const response = await ctx.call('i/update-email', { password: user.password, email: 'wm-mail-update@example.invalid' }, user);
					const errors = await ctx.runtimeErrors.waitFor(mark, 1);
					return {
						response: { status: response.status, email: response.body?.email, emailVerified: response.body?.emailVerified },
						runtimeErrorsWhileWaiting: errors.length,
					};
				});
			},
		}];
	},
};
