/**
 * Example domain showing the contract: setup() creates scenario-owned state
 * once, scenarios() lists named scenarios whose run() performs the writes and
 * returns an observation (every id in it must already have an alias).
 */
export default {
	name: 'example',
	async setup(ctx) {
		return { user: await ctx.signup('example') };
	},
	scenarios(ctx, { user }) {
		return [{
			name: 'i/update renames the user',
			run: async () => {
				const response = await ctx.call('i/update', { name: 'write matrix example' }, user);
				const rows = await ctx.sql('SELECT id, name FROM "user" WHERE id = $1', [user.id]);
				return { status: response.status, name: response.body?.name ?? null, rows };
			},
		}];
	},
};
