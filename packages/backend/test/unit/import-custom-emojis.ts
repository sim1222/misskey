process.env.NODE_ENV = 'test';

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { jest } from '@jest/globals';
import { ZipArchive } from 'archiver';
import { ImportCustomEmojisProcessorService } from '@/queue/processors/ImportCustomEmojisProcessorService.js';
import type { DbUserImportJobData } from '@/queue/types.js';
import type Bull from 'bull';

type AddedFile = {
	path: string;
	name: string;
	content: string | null;
};

function createLogger() {
	return {
		info: jest.fn(),
		warn: jest.fn(),
		succ: jest.fn(),
		error: jest.fn(),
	};
}

function createService(downloadUrl: (url: string, destination: string) => Promise<void>) {
	const logger = createLogger();
	const addedFiles: AddedFile[] = [];
	const addFile = jest.fn(async (options: { path: string; name: string }) => {
		addedFiles.push({
			path: options.path,
			name: options.name,
			content: fs.existsSync(options.path) ? fs.readFileSync(options.path, 'utf-8') : null,
		});
		return { id: `drive-${options.name}` };
	});
	const removeEmoji = jest.fn(async () => undefined);
	const addEmoji = jest.fn(async () => undefined);

	const service = new ImportCustomEmojisProcessorService(
		{} as never,
		{} as never,
		{} as never,
		{ findOneBy: jest.fn(async () => ({ id: 'file-id', url: 'https://example.com/emojis.zip' })) } as never,
		{ delete: removeEmoji } as never,
		{ add: addEmoji } as never,
		{ addFile } as never,
		{ downloadUrl } as never,
		{ logger: { createSubLogger: () => logger } } as never,
	);

	return { service, logger, addedFiles, addFile, removeEmoji, addEmoji };
}

async function writeZip(destination: string, entries: Array<{ name: string; content: string }>): Promise<void> {
	await new Promise<void>((resolve, reject) => {
		const output = fs.createWriteStream(destination);
		const archive = new ZipArchive();
		output.on('close', () => resolve());
		output.on('error', reject);
		archive.on('error', reject);
		archive.pipe(output);
		for (const entry of entries) {
			archive.append(entry.content, { name: entry.name });
		}
		void archive.finalize();
	});
}

async function runImport(
	service: ImportCustomEmojisProcessorService,
	directory: string,
	metaEmojis: unknown[],
	files: Array<{ name: string; content: string }>,
): Promise<void> {
	const zipPath = path.join(directory, 'source.zip');
	await writeZip(zipPath, [
		{ name: 'meta.json', content: JSON.stringify({ emojis: metaEmojis }) },
		...files,
	]);

	const job = { data: { fileId: 'file-id' } } as Bull.Job<DbUserImportJobData>;
	await new Promise<void>((resolve, reject) => {
		service.process(job, resolve).catch(reject);
	});
}

function record(name: string, fileName: unknown, downloaded = true) {
	return {
		downloaded,
		fileName,
		emoji: { name, category: null, aliases: [] },
	};
}

describe('ImportCustomEmojisProcessorService meta.json file names', () => {
	let directory: string;

	beforeEach(() => {
		directory = fs.mkdtempSync(path.join(os.tmpdir(), 'misskey-emoji-import-'));
	});

	afterEach(() => {
		jest.clearAllMocks();
		fs.rmSync(directory, { recursive: true, force: true });
	});

	it('imports every downloaded record that names a file inside the archive', async () => {
		const { service, logger, addedFiles, addFile, removeEmoji, addEmoji } = createService(async (_url, destination) => {
			fs.copyFileSync(path.join(directory, 'source.zip'), destination);
		});

		await runImport(service, directory, [
			record('first', 'first.png'),
			record('second', 'second.png'),
			record('not-downloaded', 'third.png', false),
		], [
			{ name: 'first.png', content: 'first-content' },
			{ name: 'second.png', content: 'second-content' },
			{ name: 'third.png', content: 'third-content' },
		]);

		expect(addFile).toHaveBeenCalledTimes(2);
		const outputPath = path.dirname(addedFiles[0].path);
		expect(addedFiles).toEqual([
			{ path: path.join(outputPath, 'first.png'), name: 'first.png', content: 'first-content' },
			{ path: path.join(outputPath, 'second.png'), name: 'second.png', content: 'second-content' },
		]);
		expect(removeEmoji).toHaveBeenCalledTimes(2);
		expect(addEmoji).toHaveBeenCalledTimes(2);
		expect(logger.warn).not.toHaveBeenCalled();
	});

	it('skips records that do not name a flat file inside the archive', async () => {
		const outsideDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'misskey-emoji-outside-'));
		const sentinelPath = path.join(outsideDirectory, 'sentinel.txt');
		fs.writeFileSync(sentinelPath, 'SENTINEL-CONTENT');

		try {
			const { service, logger, addedFiles, addFile, removeEmoji, addEmoji } = createService(async (_url, destination) => {
				fs.copyFileSync(path.join(directory, 'source.zip'), destination);
			});

			await runImport(service, directory, [
				record('valid', 'valid.png'),
				record('parent', '../outside.txt'),
				record('absolute', sentinelPath),
				record('nested', 'nested/inside.png'),
				record('backslash', 'nested\\inside.png'),
				record('dotdot', 'safe..png'),
				record('missing', 'missing.png'),
				record('not-a-string', null),
				record('empty', ''),
			], [
				{ name: 'valid.png', content: 'valid-content' },
				{ name: 'nested/inside.png', content: 'nested-content' },
				{ name: 'safe..png', content: 'dotdot-content' },
			]);

			expect(addFile).toHaveBeenCalledTimes(1);
			const outputPath = path.dirname(addedFiles[0].path);
			expect(addedFiles).toEqual([
				{ path: path.join(outputPath, 'valid.png'), name: 'valid.png', content: 'valid-content' },
			]);

			for (const file of addedFiles) {
				const relative = path.relative(outputPath, file.path);
				expect(relative.startsWith('..')).toBe(false);
				expect(path.isAbsolute(relative)).toBe(false);
			}
			expect(addedFiles.some(file => file.path === sentinelPath)).toBe(false);
			expect(addedFiles.some(file => file.content === 'SENTINEL-CONTENT')).toBe(false);

			expect(removeEmoji).toHaveBeenCalledTimes(1);
			expect(addEmoji).toHaveBeenCalledTimes(1);
			expect(logger.warn).toHaveBeenCalledTimes(8);
		} finally {
			fs.rmSync(outsideDirectory, { recursive: true, force: true });
		}
	});
});
