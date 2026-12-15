import { execFile } from 'node:child_process';
import { constants, existsSync } from 'node:fs';
import { access, stat } from 'node:fs/promises';
import { delimiter, dirname, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { watch } from 'chokidar';

const run = promisify(execFile);

async function isExecutable(file: string): Promise<boolean> {
	try {
		await access(file, constants.X_OK);
		return (await stat(file)).isFile();
	} catch {
		return false;
	}
}

async function locate(tool: 'ffmpeg' | 'ffprobe'): Promise<string | undefined> {
	const override = process.env[tool.toUpperCase() + '_PATH'];
	if (override && await isExecutable(override)) return resolve(override);
	const name = process.platform === 'win32' ? tool + '.exe' : tool;
	for (const directory of process.env.PATH?.split(delimiter) ?? []) {
		const candidate = resolve(directory, name);
		if (await isExecutable(candidate)) return candidate;
	}
	if (tool === 'ffprobe') {
		const encoder = await locate('ffmpeg');
		if (encoder) {
			const sibling = join(dirname(encoder), name);
			if (await isExecutable(sibling)) return sibling;
		}
	}
	return undefined;
}

async function videoTool(tool: 'ffmpeg' | 'ffprobe'): Promise<string> {
	const binary = await locate(tool);
	if (!binary) throw new Error('Cannot find ' + tool);
	return binary;
}

type VideoStream = { width: number; height: number; duration?: string };
type VideoMetadata = { streams: VideoStream[]; format: { duration?: string } };

export function thumbnailTime({ streams, format }: VideoMetadata): number {
	let largest: VideoStream = { width: 0, height: 0 };
	for (const stream of streams) {
		if (stream.width * stream.height > largest.width * largest.height) largest = stream;
	}
	if (!largest.width) throw new Error('No video stream in input, cannot take screenshots');
	const duration = [largest.duration, format.duration].map(Number).find(Number.isFinite);
	if (duration === undefined) throw new Error('Could not get input duration, please specify fixed timemarks');
	return duration * 5 / 100;
}

export async function captureThumbnail(source: string, output: string): Promise<void> {
	const { stdout } = await run(await videoTool('ffprobe'), [
		'-v', 'error', '-select_streams', 'v', '-show_entries', 'stream=width,height,duration:format=duration',
		'-of', 'json', '-i', source,
	]);
	await run(await videoTool('ffmpeg'), [
		'-nostdin', '-loglevel', 'error', '-ss', String(thumbnailTime(JSON.parse(stdout))), '-i', source,
		'-y', '-filter_complex', 'split=1[screen0]', '-vframes', '1', '-map', '[screen0]', output,
	]);
}

export async function* extractFrames(source: string, cwd: string): AsyncGenerator<string> {
	const filters = [
		"select=e='eq(pict_type,PICT_TYPE_I)'",
		'blackframe=amount=0',
		'metadata=mode=select:key=lavfi.blackframe.pblack:value=50:function=less',
		'scale=w=299:h=299',
	];
	const encoder = await videoTool('ffmpeg');
	const watcher = watch('.', { cwd });
	let changed = Promise.withResolvers<void>();
	let finished = false;
	let failure: unknown;
	const finish = (error?: unknown) => {
		failure = error;
		finished = true;
		changed.resolve();
	};
	const wake = () => changed.resolve();
	// Watch events are hints. A just-consumed frame can disappear during the watcher's stat call.
	watcher.on('add', wake).on('error', wake);
	const child = execFile(encoder, [
		'-nostdin', '-loglevel', 'error', '-skip_frame', 'nokey', '-lowres', '3', '-i', source, '-y',
		'-an', '-vf', filters.join(','), '-f', 'image2', '-vsync', '0', join(cwd, '%d.png'),
	], finish);
	const closed = new Promise<void>(resolve => child.once('close', () => resolve()));
	try {
		for (let i = 1; ; i++) {
			// A frame is complete once the next file exists or the encoder exits.
			while (!finished && !existsSync(join(cwd, `${i + 1}.png`))) {
				await changed.promise;
				changed = Promise.withResolvers<void>();
			}
			if (failure) throw failure;
			const frame = join(cwd, `${i}.png`);
			if (!existsSync(frame)) break;
			yield frame;
		}
	} finally {
		child.kill();
		await Promise.all([closed, watcher.close()]);
	}
}
