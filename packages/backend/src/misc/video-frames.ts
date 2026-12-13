import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { watch } from 'chokidar';

const run = promisify(execFile);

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
	// eslint-disable-next-line @typescript-eslint/prefer-nullish-coalescing -- Empty strings also use the default.
	const { stdout } = await run(process.env.FFPROBE_PATH || 'ffprobe', [
		'-v', 'error', '-select_streams', 'v', '-show_entries', 'stream=width,height,duration:format=duration',
		'-of', 'json', '-i', source,
	]);
	// eslint-disable-next-line @typescript-eslint/prefer-nullish-coalescing -- Empty strings also use the default.
	await run(process.env.FFMPEG_PATH || 'ffmpeg', [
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
	// eslint-disable-next-line @typescript-eslint/prefer-nullish-coalescing -- Empty strings also use the default.
	const child = execFile(process.env.FFMPEG_PATH || 'ffmpeg', [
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
