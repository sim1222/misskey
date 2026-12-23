import { unlink } from 'node:fs/promises';
import type { Middleware } from 'koa';
import type multer from '@koa/multer';

/**
 * Removes the file that multer wrote for the request once the rest of the middleware is done with it, whatever the outcome.
 * An endpoint keeps what it needs of the file before it answers.
 */
export const removeUpload: Middleware = async (ctx, next) => {
	try {
		await next();
	} finally {
		const file = ctx.file as multer.File | undefined;
		// The endpoint may have removed it already.
		if (file != null) await unlink(file.path).catch(() => {});
	}
};
