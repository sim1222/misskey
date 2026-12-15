import { jest } from '@jest/globals';
import { FSWatcher } from 'chokidar';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { createTempDir } from '@/misc/create-temp.js';
import { captureThumbnail, extractFrames, thumbnailTime } from '@/misc/video-frames.js';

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

describe('video binary discovery', () => {
	let dir: string;
	let cleanup: () => void;
	const binary = (file: string, script: string) => {
		writeFileSync(file, `#!${process.execPath}\n${script}\n`, { mode: 0o755 });
	};
	const encoder = (file: string) => binary(file, 'require("fs").writeFileSync(process.argv.at(-1), process.argv[1] + ":" + process.argv[process.argv.indexOf("-ss") + 1])');
	const probe = (file: string, duration: number) => binary(file, `console.log(JSON.stringify({ streams: [{ width: 1, height: 1, duration: ${duration} }], format: {} }))`);
	const thumbnail = async () => {
		await captureThumbnail('input', dir + '/out');
		return readFileSync(dir + '/out', 'utf8');
	};
	beforeEach(async () => {
		[dir, cleanup] = await createTempDir();
		mkdirSync(dir + '/bin');
		jest.replaceProperty(process, 'env', { ...process.env, PATH: dir + '/bin' });
		delete process.env.FFMPEG_PATH;
		delete process.env.FFPROBE_PATH;
	});
	afterEach(() => {
		jest.restoreAllMocks();
		cleanup();
	});

	it('prefers explicit executables over PATH, including spaces', async () => {
		encoder(process.env.FFMPEG_PATH = dir + '/my encoder');
		probe(process.env.FFPROBE_PATH = dir + '/my probe', 60);
		encoder(dir + '/bin/ffmpeg');
		probe(dir + '/bin/ffprobe', 20);
		expect(await thumbnail()).toBe(dir + '/my encoder:3');
	});
	it('skips stale overrides and uses PATH before a sibling probe', async () => {
		process.env.FFMPEG_PATH = dir + '/gone';
		process.env.FFPROBE_PATH = dir + '/missing';
		encoder(dir + '/bin/ffmpeg');
		probe(dir + '/bin/ffprobe', 20);
		expect(await thumbnail()).toBe(dir + '/bin/ffmpeg:1');
		process.env.FFMPEG_PATH = dir;
		writeFileSync(process.env.FFPROBE_PATH = dir + '/not-executable', 'invalid');
		expect(await thumbnail()).toBe(dir + '/bin/ffmpeg:1');
		encoder(process.env.FFMPEG_PATH = dir + '/encoder');
		probe(dir + '/ffprobe', 40);
		expect(await thumbnail()).toBe(dir + '/encoder:1');
	});
	it('uses the probe beside the configured encoder outside PATH', async () => {
		encoder(process.env.FFMPEG_PATH = dir + '/ffmpeg');
		probe(dir + '/ffprobe', 40);
		expect(await thumbnail()).toBe(dir + '/ffmpeg:2');
	});
	it('searches for executable names with the Windows suffix on Windows', async () => {
		const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
		try {
			Object.defineProperty(process, 'platform', { value: 'win32' });
			encoder(dir + '/bin/ffmpeg.exe');
			probe(dir + '/bin/ffprobe.exe', 60);
			expect(await thumbnail()).toBe(dir + '/bin/ffmpeg.exe:3');
		} finally {
			Object.defineProperty(process, 'platform', platform);
		}
	});
	it('reports missing executables before opening a watcher', async () => {
		const add = jest.spyOn(FSWatcher.prototype, 'add');
		delete process.env.PATH;
		await expect(thumbnail()).rejects.toThrow('Cannot find ffprobe');
		await expect(extractFrames('input', dir).next()).rejects.toThrow('Cannot find ffmpeg');
		expect(add).not.toHaveBeenCalled();
		encoder(process.env.FFMPEG_PATH = dir + '/ffmpeg');
		await expect(thumbnail()).rejects.toThrow('Cannot find ffprobe');
	});
});
