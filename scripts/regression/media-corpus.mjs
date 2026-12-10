import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// A fixed set of small media files, one per format that the upload and media
// proxy observations use. The bytes are committed instead of generated at run
// time because encoders produce different bytes in different versions;
// scripts/test/media-corpus.test.mjs pins the digest of every file.

/** The directory that holds the corpus files. */
export const corpusDir = resolve(dirname(fileURLToPath(import.meta.url)), 'media-corpus');

/**
 * Every corpus file: `file` in `corpusDir`, the file `name` it is uploaded or
 * served as, and the media type a sender declares for it (`declaredType`),
 * which the receiving side does not have to trust.
 * @type {ReadonlyArray<Readonly<{ file: string, name: string, declaredType: string }>>}
 */
export const corpus = Object.freeze([
	{ file: 'static.webp', name: 'static.webp', declaredType: 'image/webp' },
	// Two frames.
	{ file: 'animated.webp', name: 'animated.webp', declaredType: 'image/webp' },
	{ file: 'image.bmp', name: 'image.bmp', declaredType: 'image/bmp' },
	{ file: 'image.tiff', name: 'image.tiff', declaredType: 'image/tiff' },
	{ file: 'favicon.ico', name: 'favicon.ico', declaredType: 'image/x-icon' },
	{ file: 'image.avif', name: 'image.avif', declaredType: 'image/avif' },
	{ file: 'clip.mp4', name: 'clip.mp4', declaredType: 'video/mp4' },
	{ file: 'clip.webm', name: 'clip.webm', declaredType: 'video/webm' },
	{ file: 'tone.mp3', name: 'tone.mp3', declaredType: 'audio/mpeg' },
	{ file: 'tone.ogg', name: 'tone.ogg', declaredType: 'audio/ogg' },
	{ file: 'tone.wav', name: 'tone.wav', declaredType: 'audio/wav' },
	{ file: 'doc.pdf', name: 'doc.pdf', declaredType: 'application/pdf' },
	{ file: 'archive.zip', name: 'archive.zip', declaredType: 'application/zip' },
	// XML that is not SVG.
	{ file: 'note.xml', name: 'note.xml', declaredType: 'application/xml' },
	// A PNG whose IHDR chunk fails its CRC.
	{ file: 'broken-ihdr.png', name: 'broken-ihdr.png', declaredType: 'image/png' },
	// A single-color 64x64 PNG.
	{ file: 'flat.png', name: 'flat.png', declaredType: 'image/png' },
].map(entry => Object.freeze(entry)));
