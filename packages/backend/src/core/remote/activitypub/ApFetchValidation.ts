import { URL } from 'node:url';

/**
 * Whether a Content-Type header value is an Activity Streams media type.
 * Parameters (such as a JSON-LD profile or charset) and letter case are ignored.
 */
export function isActivityStreamsContentType(contentType: string | null | undefined): boolean {
	if (contentType == null) return false;
	const mediaType = contentType.split(';', 1)[0].trim().toLowerCase();
	return mediaType === 'application/activity+json' || mediaType === 'application/ld+json';
}

function originOf(url: string): string {
	return new URL(url).origin;
}

/**
 * Rejects a fetched ActivityPub document unless the response stayed on the
 * origin that was requested and carried an Activity Streams document whose id
 * is on that same origin.
 */
export function validateActivityPubFetch(args: {
	requestedUrl: string;
	responseUrl: string;
	contentType: string | null | undefined;
	object: unknown;
}): void {
	const requestedOrigin = originOf(args.requestedUrl);
	if (args.responseUrl == null || args.responseUrl === '' || originOf(args.responseUrl) !== requestedOrigin) {
		throw new Error('ActivityPub response was not fetched from the requested origin');
	}
	if (!isActivityStreamsContentType(args.contentType)) {
		throw new Error('ActivityPub response is not an Activity Streams document');
	}
	const id = (args.object as { id?: unknown } | null | undefined)?.id;
	if (id != null) {
		if (typeof id !== 'string' || originOf(id) !== requestedOrigin) {
			throw new Error('ActivityPub object id is not on the requested origin');
		}
	}
}
