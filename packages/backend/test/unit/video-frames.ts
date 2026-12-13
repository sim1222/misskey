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
