import { setTimeout as delay } from 'node:timers/promises';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createTempDir } from '@/misc/create-temp.js';
import { FileInfoService } from '@/core/FileInfoService.js';
import { VideoProcessingService } from '@/core/VideoProcessingService.js';

const files = new FileInfoService();
const clip = fileURLToPath(new URL('../../../../scripts/regression/media-corpus/clip.mp4', import.meta.url));

it('recognizes SVG documents and rejects other XML, binary data and oversize inputs', async () => {
	const [dir, cleanup] = await createTempDir();
	try {
		const path = join(dir, 'upload');
		expect(await files.checkSvg(path)).toBe(false);
		for (const svg of ['<svg/>', '<SVG/>', '<?xml version="1.0"?><svg/>', '<!--note--><svg><text>猫</text></svg>', '<!DOCTYPE svg><svg/>']) {
			writeFileSync(path, svg);
			expect(await files.checkSvg(path)).toBe(true);
			expect(await files.detectType(path)).toEqual({ mime: 'image/svg+xml', ext: 'svg' });
		}
		for (const other of ['', '<html><svg/></html>', '<svg><path></svg>', '<svg/>text', '<p>svg</p>', Buffer.from([0, 1, 2]), '<svg/>' + ' '.repeat(1024 * 1024)]) {
			writeFileSync(path, other);
			expect(await files.checkSvg(path)).toBe(false);
		}
	} finally {
		cleanup();
	}
});

it('captures the frame at five percent and removes the temporary PNG after conversion', async () => {
	const expected = execFileSync('ffmpeg', ['-loglevel', 'error', '-ss', '0.05', '-i', clip, '-frames:v', '1', '-f', 'image2pipe', '-vcodec', 'png', '-']);
	let png = '';
	const videos = new VideoProcessingService({} as any, {
		convertToJpeg: async (path: string, width: number, height: number) => {
			png = path;
			expect([width, height]).toEqual([498, 280]);
			expect(readFileSync(path)).toEqual(expected);
			return { type: 'image/jpeg' };
		},
	} as any);
	await expect(videos.generateVideoThumbnail(clip)).resolves.toMatchObject({ type: 'image/jpeg' });
	for (let i = 0; i < 100 && existsSync(dirname(png)); i++) await delay(10);
	expect(existsSync(dirname(png))).toBe(false);
	await expect(videos.generateVideoThumbnail(clip + '.missing')).rejects.toThrow();
});

it('finishes the optional video frame pass with the existing disabled classifier result', async () => {
	const [dir, cleanup] = await createTempDir();
	try {
		const source = join(dir, 'white clip.mp4');
		execFileSync('ffmpeg', ['-loglevel', 'error', '-f', 'lavfi', '-i', 'color=white:size=320x320:duration=1', '-g', '1', source]);
		const info = await files.getFileInfo(source, { skipSensitiveDetection: false, enableSensitiveMediaDetectionForVideos: true });
		expect(info).toMatchObject({ sensitive: true, porn: true, warnings: [] });
	} finally {
		cleanup();
	}
});
