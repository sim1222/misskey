import { createHash } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { join } from 'node:path';
import sharp from 'sharp';
import { FileInfoService } from '@/core/FileInfoService.js';
import { createTempDir } from '@/misc/create-temp.js';
import { genIdenticon } from '@/misc/gen-identicon.js';

it.each([
	['regression-identicon-0', '0157d0296fc8cb4c4153df62a408ec9cb35026c07dea263923c24a38123b28e1'],
	['regression-identicon-1', '99a95f045569abb2127e15143771aca8eb27d249d961d0fbc3489a7699b8d6d9'],
	['regression-identicon-2', '14031b52264aa6fbe45cc268824ecd89c21b0c9508594ef4d0b327fdb3b154ea'],
])('preserves every gradient and cell pixel of %s', async (seed, expected) => {
	const [dir, cleanup] = await createTempDir();
	try {
		const path = join(dir, 'icon.png');
		await genIdenticon(seed, createWriteStream(path));
		const rgba = await sharp(path).ensureAlpha().raw().toBuffer();
		expect(createHash('sha256').update(rgba).digest('hex')).toBe(expected);
	} finally {
		cleanup();
	}
});

it.each([
	['#000000', '09jv'],
	['#ffffff', 'TSUA'],
	['#0821c6', '0^W~'],
])('keeps the drive BlurHash average color for %s', async (background, expected) => {
	const [dir, cleanup] = await createTempDir();
	try {
		const path = join(dir, 'solid.png');
		await sharp({ create: { width: 64, height: 64, channels: 4, background } }).png().toFile(path);
		const { blurhash } = await new FileInfoService().getFileInfo(path, { skipSensitiveDetection: true });
		expect(blurhash?.slice(2, 6)).toBe(expected);
	} finally {
		cleanup();
	}
});

it('preserves the full drive BlurHash for an asymmetric multicolor image', async () => {
	const [dir, cleanup] = await createTempDir();
	try {
		const path = join(dir, 'rgb.png');
		const rgb = Buffer.from(Array.from({ length: 11 * 9 * 3 }, (_, i) => (i * 79) % 256));
		await sharp(rgb, { raw: { width: 11, height: 9, channels: 3 } }).png().toFile(path);
		const { blurhash } = await new FileInfoService().getFileInfo(path, { skipSensitiveDetection: true });
		expect(blurhash).toBe('yLHeOeN6GFXybdrxWYtPrcR;TIjLS5SdvhINC6o=OToaX9y1_RDxGmR;NarrKf%S@uR*R%WBm-ozOmkiNtXAa2NfjIs%z{kzGAWGOr');
	} finally {
		cleanup();
	}
});
