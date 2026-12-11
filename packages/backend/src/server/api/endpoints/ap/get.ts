import { Inject, Injectable } from '@nestjs/common';
import ms from 'ms';
import { Endpoint } from '@/server/api/endpoint-base.js';
import { ApResolverInaccessibleError, ApResolverService } from '@/core/remote/activitypub/ApResolverService.js';
import { ApiError } from '../../error.js';

export const meta = {
	tags: ['federation'],

	requireCredential: true,

	limit: {
		duration: ms('1hour'),
		max: 30,
	},

	errors: {
		inaccessible: {
			message: 'This object is not accessible.',
			code: 'ACCESS_DENIED',
			id: '37a06f6c-0b7b-46f3-a791-cdcba88243be',
		},
	},

	res: {
		type: 'object',
		optional: false, nullable: false,
	},
} as const;

export const paramDef = {
	type: 'object',
	properties: {
		uri: { type: 'string' },
	},
	required: ['uri'],
} as const;

// eslint-disable-next-line import/no-default-export
@Injectable()
export default class extends Endpoint<typeof meta, typeof paramDef> {
	constructor(
		private apResolverService: ApResolverService,
	) {
		super(meta, paramDef, async (ps, me) => {
			const resolver = this.apResolverService.createResolver(me);
			try {
				const object = await resolver.resolve(ps.uri);
				return object;
			} catch (err) {
				if (err instanceof ApResolverInaccessibleError) {
					throw new ApiError(meta.errors.inaccessible);
				}
				throw err;
			}
		});
	}
}
