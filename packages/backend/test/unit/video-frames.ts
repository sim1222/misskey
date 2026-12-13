import { jest } from '@jest/globals';
import { FSWatcher } from 'chokidar';
import { execFileSync } from 'node:child_process';
import { createTempDir } from '@/misc/create-temp.js';
import { extractFrames, thumbnailTime } from '@/misc/video-frames.js';

it('uses the highest-resolution video duration, falling back to the container', () => {
	const streams = [{ width: 320, height: 240, duration: '100' }, { width: 16, height: 16, duration: '10' }];
	expect(thumbnailTime({ streams, format: { duration: '20' } })).toBe(5);
	expect(thumbnailTime({ streams: [{ width: 1, height: 1, duration: 'N/A' }], format: { duration: '20' } })).toBe(1);
	expect(thumbnailTime({ streams: [{ width: 1, height: 1 }], format: { duration: '20' } })).toBe(1);
	expect(() => thumbnailTime({ streams: [], format: {} })).toThrow('No video stream');
	expect(() => thumbnailTime({ streams: [{ width: 1, height: 1 }], format: {} })).toThrow('Could not get input duration');
});

it('rejects failed frame extraction without waiting for a file event', async () => {
	const [dir, cleanup] = await createTempDir();
	try {
		await expect(extractFrames(dir + '/missing', dir).next()).rejects.toThrow('ffmpeg');
	} finally {
		cleanup();
	}
});

it('releases the frame watcher when a consumer stops early', async () => {
	const [dir, cleanup] = await createTempDir();
	try {
		const source = dir + '/clip.mp4';
		execFileSync('ffmpeg', ['-loglevel', 'error', '-f', 'lavfi', '-i', 'color=white:size=320x320:duration=1', '-g', '1', source]);
		const frames = extractFrames(source, dir);
		const close = jest.spyOn(FSWatcher.prototype, 'close');
		try {
			expect(await frames.next()).toEqual({ done: false, value: dir + '/1.png' });
		} finally {
			try {
				await frames.return();
				expect(close).toHaveBeenCalledTimes(1);
			} finally {
				close.mockRestore();
			}
		}
	} finally {
		cleanup();
	}
});
