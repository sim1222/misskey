import { Inject, Injectable } from '@nestjs/common';
import { captureThumbnail } from '@/misc/video-frames.js';
import { DI } from '@/di-symbols.js';
import type { Config } from '@/config.js';
import { ImageProcessingService } from '@/core/ImageProcessingService.js';
import type { IImage } from '@/core/ImageProcessingService.js';
import { createTempDir } from '@/misc/create-temp.js';

@Injectable()
export class VideoProcessingService {
	constructor(
		@Inject(DI.config)
		private config: Config,

		private imageProcessingService: ImageProcessingService,
	) {
	}

	public async generateVideoThumbnail(source: string): Promise<IImage> {
		const [dir, cleanup] = await createTempDir();
	
		try {
			await captureThumbnail(source, `${dir}/out.png`);
	
			// JPEGに変換 (Webpでもいいが、MastodonはWebpをサポートせず表示できなくなる)
			return await this.imageProcessingService.convertToJpeg(`${dir}/out.png`, 498, 280);
		} finally {
			cleanup();
		}
	}
}

