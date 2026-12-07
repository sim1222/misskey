import assert from 'node:assert/strict';
import { test } from 'node:test';
import { flagVariants, pagingVariants, rowDigests } from '../regression/read-matrix-cases.mjs';

const items = ['e', 'd', 'c', 'b', 'a'].map((id, index) => ({ id, createdAt: new Date(Date.UTC(2026, 0, 1, 0, 0, 10 - index)).toISOString() }));

test('paging variants derive id and date cursors from the full default list', () => {
	const variants = Object.fromEntries(pagingVariants(items, { dates: true }).map(v => [v.label, v.params]));
	assert.deepEqual(variants.default, {});
	assert.deepEqual(variants['limit=1'], { limit: 1 });
	assert.deepEqual(variants.untilId, { untilId: 'd', limit: 100 });
	assert.deepEqual(variants.sinceId, { sinceId: 'b', limit: 100 });
	assert.deepEqual(variants['sinceId limit=1'], { sinceId: 'b', limit: 1 });
	assert.deepEqual(variants['sinceId+untilId'], { sinceId: 'b', untilId: 'd', limit: 100 });
	assert.deepEqual(variants.untilDate, { untilDate: Date.parse(items[1].createdAt), limit: 100 });
	assert.deepEqual(variants['sinceDate+untilDate'], { sinceDate: Date.parse(items[3].createdAt), untilDate: Date.parse(items[1].createdAt), limit: 100 });
	assert.deepEqual(variants['id wins over date'], { untilId: 'd', sinceDate: Date.parse(items[3].createdAt), limit: 100 });
	assert.deepEqual(variants['sinceDate=0'], { sinceDate: 0, limit: 100 });
	// Every cursor is also paired with a limit smaller than its window so the
	// kept end of the window (newest or oldest) is observed.
	assert.deepEqual(variants['untilId limit=3'], { untilId: 'd', limit: 3 });
	assert.deepEqual(variants['sinceId+untilId limit=1'], { sinceId: 'b', untilId: 'd', limit: 1 });
	assert.deepEqual(variants['untilDate limit=3'], { untilDate: Date.parse(items[1].createdAt), limit: 3 });
	assert.deepEqual(variants['sinceDate limit=1'], { sinceDate: Date.parse(items[3].createdAt), limit: 1 });
	assert.deepEqual(variants['sinceDate+untilDate limit=1'], { sinceDate: Date.parse(items[3].createdAt), untilDate: Date.parse(items[1].createdAt), limit: 1 });
	assert.deepEqual(variants['id wins over date limit=1'], { untilId: 'd', sinceDate: Date.parse(items[3].createdAt), limit: 1 });
	assert.ok(!pagingVariants(items, { dates: false }).some(v => /Date/.test(v.label)), 'date cursors only where the endpoint accepts them');
});

test('short lists only produce the cursor-free variants', () => {
	assert.deepEqual(pagingVariants(items.slice(0, 3), { dates: true }).map(v => v.label), ['default', 'limit=1', 'limit=3', 'limit=100']);
});

test('row digests keep identity and order and change with packed content', () => {
	const rows = [{ id: '<n1>', text: 'a' }, { id: '<n2>', text: 'b' }];
	const digests = rowDigests(rows);
	assert.deepEqual(digests.map(([id]) => id), ['<n1>', '<n2>']);
	assert.deepEqual(rowDigests(structuredClone(rows)), digests);
	assert.notDeepEqual(rowDigests([rows[0], { ...rows[1], text: 'changed' }])[1], digests[1]);
	assert.deepEqual(rowDigests([rows[1], rows[0]]).map(([id]) => id), ['<n2>', '<n1>']);
	assert.match(rowDigests({ error: 'x' }), /^[0-9a-f]{16}$/, 'non-list bodies get one digest');
});

test('flag variants cover the default, each flip, all true and all false without duplicates', () => {
	const variants = flagVariants({ includeMyRenotes: true, includeLocalRenotes: true, withFiles: false });
	assert.deepEqual(variants, [
		{ label: 'flags default', params: {} },
		{ label: 'includeMyRenotes=false', params: { includeMyRenotes: false } },
		{ label: 'includeLocalRenotes=false', params: { includeLocalRenotes: false } },
		{ label: 'withFiles=true', params: { withFiles: true } },
		{ label: 'all false', params: { includeMyRenotes: false, includeLocalRenotes: false, withFiles: false } },
	], 'all true equals flipping the only false default, so it appears once');
	assert.deepEqual(flagVariants({ withFiles: false }).map(v => v.label), ['flags default', 'withFiles=true'], 'all true/false collapse into the flips');
	assert.deepEqual(flagVariants({}).map(v => v.label), ['flags default']);
});

test('extra flag variants are appended once and keep their own labels', () => {
	const variants = flagVariants({ withFiles: false }, [{ label: 'fileType=image/png', params: { fileType: ['image/png'] } }, { label: 'withFiles=true again', params: { withFiles: true } }]);
	assert.deepEqual(variants.map(v => v.label), ['flags default', 'withFiles=true', 'fileType=image/png']);
});

test('reduced paging keeps one cursor in each direction', () => {
	assert.deepEqual(pagingVariants(items, { dates: true, reduced: true }).map(v => v.label), ['default', 'limit=1', 'untilId', 'sinceId', 'sinceId limit=1']);
	assert.deepEqual(pagingVariants(items.slice(0, 3), { dates: true, reduced: true }).map(v => v.label), ['default', 'limit=1']);
});

test('outside cursors page from ids the list does not contain', () => {
	const variants = pagingVariants(items, { dates: false, cursors: [{ label: 'deleted', id: 'x1' }, { label: 'hidden', id: 'c' }] });
	const outside = Object.fromEntries(variants.filter(v => /deleted|hidden/.test(v.label)).map(v => [v.label, v.params]));
	assert.deepEqual(outside, {
		'untilId=deleted': { untilId: 'x1', limit: 100 }, 'sinceId=deleted': { sinceId: 'x1', limit: 100 },
		'untilId=hidden': { untilId: 'c', limit: 100 }, 'sinceId=hidden': { sinceId: 'c', limit: 100 },
	});
	assert.ok(pagingVariants(items.slice(0, 2), { dates: false, cursors: [{ label: 'deleted', id: 'x1' }] }).some(v => v.label === 'untilId=deleted'), 'outside cursors do not need a long list');
	assert.ok(!pagingVariants(items, { dates: false, reduced: true, cursors: [{ label: 'deleted', id: 'x1' }] }).some(v => v.label === 'untilId=deleted'), 'reduced paging skips them');
});
