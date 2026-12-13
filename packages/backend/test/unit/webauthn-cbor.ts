import { createHash } from 'node:crypto';
import { jest } from '@jest/globals';
import bcrypt from 'bcryptjs';
import { cbor, coseKey } from '../../../../scripts/regression/webauthn.mjs';
import KeyDone from '@/server/api/endpoints/i/2fa/key-done.js';

it.each([[-7, 'signature invalid'], [-257, 'alg mismatch']] as const)('reads a hex attestation and its numeric COSE key (%i)', async (algorithm, error) => {
	const hash = (value: Buffer) => createHash('sha256').update(value).digest();
	const hostname = 'example.test';
	const password = await bcrypt.hash('fixture', 4);
	const verify = jest.fn((_input: { publicKey: Map<number, Buffer> }) => ({ valid: false }));
	const endpoint = new KeyDone(
		{ hostname, host: hostname, scheme: 'https' } as any,
		{ findOneByOrFail: async () => ({ password, twoFactorEnabled: true }) } as any,
		{} as any, {} as any, {} as any, {} as any, { hash, getProcedures: () => ({ fixture: { verify } }) } as any,
	);
	const key = coseKey({ x: Buffer.alloc(32, 1), y: Buffer.alloc(32, 2) }, algorithm);
	const authData = Buffer.concat([hash(Buffer.from(hostname)), Buffer.from([0x41]), Buffer.alloc(22), key]);
	const request = {
		clientDataJSON: JSON.stringify({ type: 'webauthn.create', origin: 'https://' + hostname }),
		attestationObject: cbor({ fmt: 'fixture', attStmt: {}, authData }).toString('hex'),
		password: 'fixture', challengeId: '1', name: 'fixture',
	};
	await expect(endpoint.exec(request, { id: '1' } as any, null)).rejects.toThrow(error);
	if (algorithm === -7) {
		const { publicKey } = verify.mock.calls[0][0];
		expect(publicKey.get(-2)).toEqual(Buffer.alloc(32, 1));
		expect(publicKey.get(-3)).toEqual(Buffer.alloc(32, 2));
	} else {
		expect(verify).not.toHaveBeenCalled();
	}
});
