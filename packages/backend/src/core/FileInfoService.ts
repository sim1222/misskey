import * as fs from "node:fs";
import * as crypto from "node:crypto";
import * as stream from "node:stream";
import * as util from "node:util";
import { Inject, Injectable } from "@nestjs/common";
import { fileTypeFromFile } from "file-type";
import { extractFrames } from "@/misc/video-frames.js";
import isSvg from "is-svg";
import probeImageSize from "probe-image-size";
import sharp from "sharp";
import { driveBlurhash } from '@/misc/drive-blurhash.js';
import { createTempDir } from "@/misc/create-temp.js";

const pipeline = util.promisify(stream.pipeline);

export type FileInfo = {
	size: number;
	md5: string;
	type: {
		mime: string;
		ext: string | null;
	};
	width?: number;
	height?: number;
	orientation?: number;
	blurhash?: string;
	sensitive: boolean;
	porn: boolean;
	warnings: string[];
};

const TYPE_OCTET_STREAM = {
	mime: "application/octet-stream",
	ext: null,
};

const TYPE_SVG = {
	mime: "image/svg+xml",
	ext: "svg",
};
@Injectable()
export class FileInfoService {
	constructor() {}

	/**
	 * Get file information
	 */
	public async getFileInfo(
		path: string,
		opts: {
			skipSensitiveDetection: boolean;
			sensitiveThreshold?: number;
			sensitiveThresholdForPorn?: number;
			enableSensitiveMediaDetectionForVideos?: boolean;
		},
	): Promise<FileInfo> {
		const warnings = [] as string[];

		const size = await this.getFileSize(path);
		const md5 = await this.calcHash(path);

		let type = await this.detectType(path);

		// image dimensions
		let width: number | undefined;
		let height: number | undefined;
		let orientation: number | undefined;

		if (
			[
				"image/jpeg",
				"image/gif",
				"image/png",
				"image/apng",
				"image/webp",
				"image/bmp",
				"image/tiff",
				"image/svg+xml",
				"image/vnd.adobe.photoshop",
			].includes(type.mime)
		) {
			const imageSize = await this.detectImageSize(path).catch((e) => {
				warnings.push(`detectImageSize failed: ${e}`);
				return undefined;
			});

			// うまく判定できない画像は octet-stream にする
			if (!imageSize) {
				warnings.push("cannot detect image dimensions");
				type = TYPE_OCTET_STREAM;
			} else if (imageSize.wUnits === "px") {
				width = imageSize.width;
				height = imageSize.height;
				orientation = imageSize.orientation;

				// 制限を超えている画像は octet-stream にする
				if (imageSize.width > 16383 || imageSize.height > 16383) {
					warnings.push("image dimensions exceeds limits");
					type = TYPE_OCTET_STREAM;
				}
			} else {
				warnings.push(`unsupported unit type: ${imageSize.wUnits}`);
			}
		}

		let blurhash: string | undefined;

		if (
			[
				"image/jpeg",
				"image/gif",
				"image/png",
				"image/apng",
				"image/webp",
				"image/svg+xml",
			].includes(type.mime)
		) {
			blurhash = await this.getBlurhash(path).catch((e) => {
				warnings.push(`getBlurhash failed: ${e}`);
				return undefined;
			});
		}

		let sensitive = false;
		let porn = false;

		if (!opts.skipSensitiveDetection) {
			await this.detectSensitivity(
				path,
				type.mime,
				opts.sensitiveThreshold ?? 0.5,
				opts.sensitiveThresholdForPorn ?? 0.75,
				opts.enableSensitiveMediaDetectionForVideos ?? false,
			).then(
				(value) => {
					[sensitive, porn] = value;
				},
				(error) => {
					warnings.push(`detectSensitivity failed: ${error}`);
				},
			);
		}

		return {
			size,
			md5,
			type,
			width,
			height,
			orientation,
			blurhash,
			sensitive,
			porn,
			warnings,
		};
	}

	private async detectSensitivity(
		source: string,
		mime: string,
		sensitiveThreshold: number,
		sensitiveThresholdForPorn: number,
		analyzeVideo: boolean,
	): Promise<[sensitive: boolean, porn: boolean]> {
		let sensitive = false;
		let porn = false;

		if (["image/jpeg", "image/png", "image/webp"].includes(mime)) {
			// Automatic AI detection is disabled in this fork.
		} else if (
			analyzeVideo &&
			(mime === "image/apng" || mime.startsWith("video/"))
		) {
			const [outDir, disposeOutDir] = await createTempDir();
			try {
				const results: [sensitive: boolean, porn: boolean][] = [];
				let frameIndex = 0;
				let targetIndex = 0;
				let nextIndex = 1;
				for await (const path of extractFrames(source, outDir)) {
					try {
						const index = frameIndex++;
						if (index !== targetIndex) {
							continue;
						}
						targetIndex = nextIndex;
						nextIndex += index; // fibonacci sequence によってフレーム数制限を掛ける
						// Automatic AI detection is disabled in this fork.
					} finally {
						await fs.promises.unlink(path);
					}
				}
				sensitive =
					results.filter((x) => x[0]).length >=
					Math.ceil(results.length * sensitiveThreshold);
				porn =
					results.filter((x) => x[1]).length >=
					Math.ceil(results.length * sensitiveThresholdForPorn);
			} finally {
				disposeOutDir();
			}
		}

		return [sensitive, porn];
	}

	/**
	 * Detect MIME Type and extension
	 */
	public async detectType(path: string): Promise<{
		mime: string;
		ext: string | null;
	}> {
		// Check 0 byte
		const fileSize = await this.getFileSize(path);
		if (fileSize === 0) {
			return TYPE_OCTET_STREAM;
		}

		const type = await fileTypeFromFile(path);

		if (type) {
			// XMLはSVGかもしれない
			if (type.mime === "application/xml" && (await this.checkSvg(path))) {
				return TYPE_SVG;
			}

			return {
				mime: type.mime,
				ext: type.ext,
			};
		}

		// 種類が不明でもSVGかもしれない
		if (await this.checkSvg(path)) {
			return TYPE_SVG;
		}

		// それでも種類が不明なら application/octet-stream にする
		return TYPE_OCTET_STREAM;
	}

	/**
	 * Check the file is SVG or not
	 */
	public async checkSvg(path: string) {
		try {
			const size = await this.getFileSize(path);
			if (size > 1 * 1024 * 1024) return false;
			return isSvg(fs.readFileSync(path, "utf8"));
		} catch {
			return false;
		}
	}

	/**
	 * Get file size
	 */
	public async getFileSize(path: string): Promise<number> {
		const getStat = util.promisify(fs.stat);
		return (await getStat(path)).size;
	}

	/**
	 * Calculate MD5 hash
	 */
	private async calcHash(path: string): Promise<string> {
		const hash = crypto.createHash("md5").setEncoding("hex");
		await pipeline(fs.createReadStream(path), hash);
		return hash.read();
	}

	/**
	 * Detect dimensions of image
	 */
	private async detectImageSize(path: string): Promise<{
		width: number;
		height: number;
		wUnits: string;
		hUnits: string;
		orientation?: number;
	}> {
		const readable = fs.createReadStream(path);
		const imageSize = await probeImageSize(readable);
		readable.destroy();
		return imageSize;
	}

	/**
	 * Calculate average color of image
	 */
	private getBlurhash(path: string): Promise<string> {
		return new Promise((resolve, reject) => {
			sharp(path)
				.raw()
				.ensureAlpha()
				.resize(64, 64, { fit: "inside" })
				.toBuffer((err, buffer, { width, height }) => {
					if (err) return reject(err);

					let hash;

					try {
						hash = driveBlurhash(new Uint8ClampedArray(buffer), width, height);
					} catch (e) {
						return reject(e);
					}

					resolve(hash);
				});
		});
	}
}
