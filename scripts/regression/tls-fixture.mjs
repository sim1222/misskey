import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);

/**
 * Creates a throw-away test CA and a server certificate for the IP address
 * 127.0.0.1, both valid for two days, in a new directory under the system's
 * temporary directory, with the openssl command. The keys never enter the
 * repository; `cleanup()` removes the directory and may be called more than once.
 *
 * `keyPem` and `certPem` are for a TLS server (`https.createServer`,
 * `tls.createSecureContext`); `caPath` is for NODE_EXTRA_CA_CERTS and `caPem`
 * for a client's `ca` option.
 * @returns {Promise<{ dir: string, caPath: string, caPem: string, keyPem: string, certPem: string, cleanup: () => Promise<void> }>}
 */
export async function createTlsFixture() {
	const dir = await mkdtemp(join(tmpdir(), 'misskey-tls-fixture-'));
	const cleanup = () => rm(dir, { recursive: true, force: true });
	const path = name => join(dir, name);
	try {
		await run('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', path('ca-key.pem'), '-out', path('ca.pem'), '-days', '2', '-subj', '/CN=Misskey regression test CA']);
		await run('openssl', ['req', '-newkey', 'rsa:2048', '-nodes', '-keyout', path('key.pem'), '-out', path('request.pem'), '-subj', '/CN=127.0.0.1']);
		await writeFile(path('extensions'), 'subjectAltName=IP:127.0.0.1\nbasicConstraints=CA:FALSE\nkeyUsage=digitalSignature,keyEncipherment\nextendedKeyUsage=serverAuth\n');
		await run('openssl', ['x509', '-req', '-in', path('request.pem'), '-CA', path('ca.pem'), '-CAkey', path('ca-key.pem'), '-set_serial', '1', '-out', path('cert.pem'), '-days', '2', '-extfile', path('extensions')]);
		const [caPem, keyPem, certPem] = await Promise.all(['ca.pem', 'key.pem', 'cert.pem'].map(name => readFile(path(name), 'utf8')));
		return { dir, caPath: path('ca.pem'), caPem, keyPem, certPem, cleanup };
	} catch (error) {
		await cleanup();
		throw error;
	}
}
