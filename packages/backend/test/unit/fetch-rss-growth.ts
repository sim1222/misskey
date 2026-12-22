import FetchRss from '@/server/api/endpoints/fetch-rss.js';
import type { HttpRequestService } from '@/core/HttpRequestService.js';
import type { Config } from '@/config.js';

describe('The time fetch-rss takes', () => {
	it.each([
		['openings without an end', '<'.repeat(100000)],
		['blocks without an end', 'a<p'.repeat(33333)],
		['blocks at the end of their line', 'a<p>\n'.repeat(20000)],
		['openings before a line break that ends them', `${'<'.repeat(100000)}\r>`],
	])('grows with the length of a description only: %s', async (_, description) => {
		const document = `<?xml version="1.0"?><rss version="2.0"><channel><title>Feed</title><item><title>Item</title><description><![CDATA[${description}]]></description></item></channel></rss>`;
		const httpRequestService = { getResponse: async () => ({ text: async () => document }) } as unknown as HttpRequestService;
		const endpoint = new FetchRss({ userAgent: 'test' } as Config, httpRequestService);
		const start = performance.now();
		await endpoint.exec({ url: 'https://feed.test/' }, null as never, null);
		expect(performance.now() - start).toBeLessThan(500);
	}, 60000);
});
