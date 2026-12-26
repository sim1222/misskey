process.env.NODE_ENV = 'test';

import * as assert from 'assert';
import { jest } from '@jest/globals';
import * as lolex from '@sinonjs/fake-timers';
import { DataSource } from 'typeorm';
import TestChart from '@/core/chart/charts/test.js';
import TestGroupedChart from '@/core/chart/charts/test-grouped.js';
import TestUniqueChart from '@/core/chart/charts/test-unique.js';
import TestIntersectionChart from '@/core/chart/charts/test-intersection.js';
import { entity as TestChartEntity } from '@/core/chart/charts/entities/test.js';
import { entity as TestGroupedChartEntity } from '@/core/chart/charts/entities/test-grouped.js';
import { entity as TestUniqueChartEntity } from '@/core/chart/charts/entities/test-unique.js';
import { entity as TestIntersectionChartEntity } from '@/core/chart/charts/entities/test-intersection.js';
import { loadConfig } from '@/config.js';
import type { AppLockService } from '@/core/AppLockService';
import Logger from '@/logger.js';

describe('Chart', () => {
	const config = loadConfig();
	const appLockService = {
		getChartInsertLock: jest.fn().mockImplementation(() => Promise.resolve(() => {})),
	} as unknown as jest.Mocked<AppLockService>;

	let db: DataSource | undefined;

	let testChart: TestChart;
	let testGroupedChart: TestGroupedChart;
	let testUniqueChart: TestUniqueChart;
	let testIntersectionChart: TestIntersectionChart;
	let clock: lolex.InstalledClock;

	beforeEach(async () => {
		if (db) db.destroy();

		db = new DataSource({
			type: 'postgres',
			host: config.db.host,
			port: config.db.port,
			username: config.db.user,
			password: config.db.pass,
			database: config.db.db,
			extra: {
				statement_timeout: 1000 * 10,
				...config.db.extra,
			},
			synchronize: true,
			dropSchema: true,
			maxQueryExecutionTime: 300,
			entities: [
				TestChartEntity.hour, TestChartEntity.day,
				TestGroupedChartEntity.hour, TestGroupedChartEntity.day,
				TestUniqueChartEntity.hour, TestUniqueChartEntity.day,
				TestIntersectionChartEntity.hour, TestIntersectionChartEntity.day,
			],
			migrations: ['../../migration/*.js'],
		});

		await db.initialize();

		const logger = new Logger('chart'); // TODO: モックにする
		testChart = new TestChart(db, appLockService, logger);
		testGroupedChart = new TestGroupedChart(db, appLockService, logger);
		testUniqueChart = new TestUniqueChart(db, appLockService, logger);
		testIntersectionChart = new TestIntersectionChart(db, appLockService, logger);

		clock = lolex.install({
			now: new Date(Date.UTC(2000, 0, 1, 0, 0, 0)),
			// Only chart timestamps are simulated; PostgreSQL needs real I/O scheduling.
			toFake: ['Date'],
			shouldClearNativeTimers: true,
		});
	});

	afterEach(() => {
		clock.uninstall();
	});

	afterAll(async () => {
		if (db) await db.destroy();
	});

	it('Can updates', async () => {
		await testChart.increment();
		await testChart.save();

		const chartHours = await testChart.getChart('hour', 3, null);
		const chartDays = await testChart.getChart('day', 3, null);

		assert.deepStrictEqual(chartHours, {
			foo: {
				dec: [0, 0, 0],
				inc: [1, 0, 0],
				total: [1, 0, 0],
			},
		});

		assert.deepStrictEqual(chartDays, {
			foo: {
				dec: [0, 0, 0],
				inc: [1, 0, 0],
				total: [1, 0, 0],
			},
		});
	});

	it('Can updates (dec)', async () => {
		await testChart.decrement();
		await testChart.save();

		const chartHours = await testChart.getChart('hour', 3, null);
		const chartDays = await testChart.getChart('day', 3, null);

		assert.deepStrictEqual(chartHours, {
			foo: {
				dec: [1, 0, 0],
				inc: [0, 0, 0],
				total: [-1, 0, 0],
			},
		});

		assert.deepStrictEqual(chartDays, {
			foo: {
				dec: [1, 0, 0],
				inc: [0, 0, 0],
				total: [-1, 0, 0],
			},
		});
	});

	it('Empty chart', async () => {
		const chartHours = await testChart.getChart('hour', 3, null);
		const chartDays = await testChart.getChart('day', 3, null);

		assert.deepStrictEqual(chartHours, {
			foo: {
				dec: [0, 0, 0],
				inc: [0, 0, 0],
				total: [0, 0, 0],
			},
		});

		assert.deepStrictEqual(chartDays, {
			foo: {
				dec: [0, 0, 0],
				inc: [0, 0, 0],
				total: [0, 0, 0],
			},
		});
	});

	it('Can updates at multiple times at same time', async () => {
		await testChart.increment();
		await testChart.increment();
		await testChart.increment();
		await testChart.save();

		const chartHours = await testChart.getChart('hour', 3, null);
		const chartDays = await testChart.getChart('day', 3, null);

		assert.deepStrictEqual(chartHours, {
			foo: {
				dec: [0, 0, 0],
				inc: [3, 0, 0],
				total: [3, 0, 0],
			},
		});

		assert.deepStrictEqual(chartDays, {
			foo: {
				dec: [0, 0, 0],
				inc: [3, 0, 0],
				total: [3, 0, 0],
			},
		});
	});

	it('複数回saveされてもデータの更新は一度だけ', async () => {
		await testChart.increment();
		await testChart.save();
		await testChart.save();
		await testChart.save();

		const chartHours = await testChart.getChart('hour', 3, null);
		const chartDays = await testChart.getChart('day', 3, null);

		assert.deepStrictEqual(chartHours, {
			foo: {
				dec: [0, 0, 0],
				inc: [1, 0, 0],
				total: [1, 0, 0],
			},
		});

		assert.deepStrictEqual(chartDays, {
			foo: {
				dec: [0, 0, 0],
				inc: [1, 0, 0],
				total: [1, 0, 0],
			},
		});
	});

	it('Can updates at different times', async () => {
		await testChart.increment();
		await testChart.save();

		clock.tick('01:00:00');

		await testChart.increment();
		await testChart.save();

		const chartHours = await testChart.getChart('hour', 3, null);
		const chartDays = await testChart.getChart('day', 3, null);

		assert.deepStrictEqual(chartHours, {
			foo: {
				dec: [0, 0, 0],
				inc: [1, 1, 0],
				total: [2, 1, 0],
			},
		});

		assert.deepStrictEqual(chartDays, {
			foo: {
				dec: [0, 0, 0],
				inc: [2, 0, 0],
				total: [2, 0, 0],
			},
		});
	});

	// 仕様上はこうなってほしいけど、実装は難しそうなのでskip
	/*
	it('Can updates at different times without save', async () => {
		await testChart.increment();

		clock.tick('01:00:00');

		await testChart.increment();
		await testChart.save();

		const chartHours = await testChart.getChart('hour', 3, null);
		const chartDays = await testChart.getChart('day', 3, null);

		assert.deepStrictEqual(chartHours, {
			foo: {
				dec: [0, 0, 0],
				inc: [1, 1, 0],
				total: [2, 1, 0]
			},
		});

		assert.deepStrictEqual(chartDays, {
			foo: {
				dec: [0, 0, 0],
				inc: [2, 0, 0],
				total: [2, 0, 0]
			},
		});
	});
	*/

	it('Can padding', async () => {
		await testChart.increment();
		await testChart.save();

		clock.tick('02:00:00');

		await testChart.increment();
		await testChart.save();

		const chartHours = await testChart.getChart('hour', 3, null);
		const chartDays = await testChart.getChart('day', 3, null);

		assert.deepStrictEqual(chartHours, {
			foo: {
				dec: [0, 0, 0],
				inc: [1, 0, 1],
				total: [2, 1, 1],
			},
		});

		assert.deepStrictEqual(chartDays, {
			foo: {
				dec: [0, 0, 0],
				inc: [2, 0, 0],
				total: [2, 0, 0],
			},
		});
	});

	// 要求された範囲にログがひとつもない場合でもパディングできる
	it('Can padding from past range', async () => {
		await testChart.increment();
		await testChart.save();

		clock.tick('05:00:00');

		const chartHours = await testChart.getChart('hour', 3, null);
		const chartDays = await testChart.getChart('day', 3, null);

		assert.deepStrictEqual(chartHours, {
			foo: {
				dec: [0, 0, 0],
				inc: [0, 0, 0],
				total: [1, 1, 1],
			},
		});

		assert.deepStrictEqual(chartDays, {
			foo: {
				dec: [0, 0, 0],
				inc: [1, 0, 0],
				total: [1, 0, 0],
			},
		});
	});

	// 要求された範囲の最も古い箇所に位置するログが存在しない場合でもパディングできる
	// Issue #3190
	it('Can padding from past range 2', async () => {
		await testChart.increment();
		await testChart.save();

		clock.tick('05:00:00');

		await testChart.increment();
		await testChart.save();

		const chartHours = await testChart.getChart('hour', 3, null);
		const chartDays = await testChart.getChart('day', 3, null);

		assert.deepStrictEqual(chartHours, {
			foo: {
				dec: [0, 0, 0],
				inc: [1, 0, 0],
				total: [2, 1, 1],
			},
		});

		assert.deepStrictEqual(chartDays, {
			foo: {
				dec: [0, 0, 0],
				inc: [2, 0, 0],
				total: [2, 0, 0],
			},
		});
	});

	it('Can specify offset', async () => {
		await testChart.increment();
		await testChart.save();

		clock.tick('01:00:00');

		await testChart.increment();
		await testChart.save();

		const chartHours = await testChart.getChart('hour', 3, new Date(Date.UTC(2000, 0, 1, 0, 0, 0)));
		const chartDays = await testChart.getChart('day', 3, new Date(Date.UTC(2000, 0, 1, 0, 0, 0)));

		assert.deepStrictEqual(chartHours, {
			foo: {
				dec: [0, 0, 0],
				inc: [1, 0, 0],
				total: [1, 0, 0],
			},
		});

		assert.deepStrictEqual(chartDays, {
			foo: {
				dec: [0, 0, 0],
				inc: [2, 0, 0],
				total: [2, 0, 0],
			},
		});
	});

	it('Can specify offset (floor time)', async () => {
		clock.tick('00:30:00');

		await testChart.increment();
		await testChart.save();

		clock.tick('01:30:00');

		await testChart.increment();
		await testChart.save();

		const chartHours = await testChart.getChart('hour', 3, new Date(Date.UTC(2000, 0, 1, 0, 0, 0)));
		const chartDays = await testChart.getChart('day', 3, new Date(Date.UTC(2000, 0, 1, 0, 0, 0)));

		assert.deepStrictEqual(chartHours, {
			foo: {
				dec: [0, 0, 0],
				inc: [1, 0, 0],
				total: [1, 0, 0],
			},
		});

		assert.deepStrictEqual(chartDays, {
			foo: {
				dec: [0, 0, 0],
				inc: [2, 0, 0],
				total: [2, 0, 0],
			},
		});
	});

	describe('Grouped', () => {
		it('Can updates', async () => {
			await testGroupedChart.increment('alice');
			await testGroupedChart.save();

			const aliceChartHours = await testGroupedChart.getChart('hour', 3, null, 'alice');
			const aliceChartDays = await testGroupedChart.getChart('day', 3, null, 'alice');
			const bobChartHours = await testGroupedChart.getChart('hour', 3, null, 'bob');
			const bobChartDays = await testGroupedChart.getChart('day', 3, null, 'bob');

			assert.deepStrictEqual(aliceChartHours, {
				foo: {
					dec: [0, 0, 0],
					inc: [1, 0, 0],
					total: [1, 0, 0],
				},
			});

			assert.deepStrictEqual(aliceChartDays, {
				foo: {
					dec: [0, 0, 0],
					inc: [1, 0, 0],
					total: [1, 0, 0],
				},
			});

			assert.deepStrictEqual(bobChartHours, {
				foo: {
					dec: [0, 0, 0],
					inc: [0, 0, 0],
					total: [0, 0, 0],
				},
			});

			assert.deepStrictEqual(bobChartDays, {
				foo: {
					dec: [0, 0, 0],
					inc: [0, 0, 0],
					total: [0, 0, 0],
				},
			});
		});

		it('Keeps the group as it is', async () => {
			const group = 'a\'b"c\\d{e},f:id';
			await testGroupedChart.increment(group);
			await testGroupedChart.save();
			await testGroupedChart.increment(group);
			await testGroupedChart.save();

			for (const [entity, span] of [[TestGroupedChartEntity.hour, 'hour'], [TestGroupedChartEntity.day, 'day']] as const) {
				const rows = await db!.getRepository(entity).find();
				assert.deepStrictEqual(rows.map(row => row.group), [group]);

				const chart = await testGroupedChart.getChart(span, 1, null, group);
				assert.deepStrictEqual(chart, { foo: { dec: [0], inc: [2], total: [2] } });
			}
		});

		describe.each([
			['hour', 60 * 60 * 1000, TestGroupedChartEntity.hour],
			['day', 24 * 60 * 60 * 1000, TestGroupedChartEntity.day],
		] as const)('Last row of a group among rows of other groups (%s)', (span, step, entity) => {
			/** Saves one increment for each of the listed groups, one list per consecutive span. */
			const saveSpans = async (...spans: string[][]) => {
				for (const [index, groups] of spans.entries()) {
					if (index > 0) clock.tick(step);
					for (const group of groups) await testGroupedChart.increment(group);
					await testGroupedChart.save();
				}
			};

			it('Can padding when the group has no row in the range', async () => {
				await saveSpans(['alice', 'bob'], ['alice', 'bob'], ['bob'], ['bob'], ['bob'], ['bob', 'carol']);

				assert.deepStrictEqual(await testGroupedChart.getChart(span, 3, null, 'alice'), {
					foo: { dec: [0, 0, 0], inc: [0, 0, 0], total: [2, 2, 2] },
				});
				assert.deepStrictEqual(await testGroupedChart.getChart(span, 3, null, 'bob'), {
					foo: { dec: [0, 0, 0], inc: [1, 1, 1], total: [6, 5, 4] },
				});
				assert.deepStrictEqual(await testGroupedChart.getChart(span, 3, null, 'dave'), {
					foo: { dec: [0, 0, 0], inc: [0, 0, 0], total: [0, 0, 0] },
				});
			});

			it('Can padding from the last row before the range', async () => {
				await saveSpans(['alice', 'bob'], ['alice'], ['bob'], ['bob'], ['alice', 'bob'], ['bob']);

				assert.deepStrictEqual(await testGroupedChart.getChart(span, 3, null, 'alice'), {
					foo: { dec: [0, 0, 0], inc: [0, 1, 0], total: [3, 3, 2] },
				});
			});

			it('Can padding from a row newer than the range', async () => {
				const start = new Date();
				await saveSpans(['bob'], ['bob'], ['alice', 'bob'], ['bob']);

				assert.deepStrictEqual(await testGroupedChart.getChart(span, 1, start, 'alice'), {
					foo: { dec: [0], inc: [0], total: [0] },
				});
			});

			it('Accumulates from the last row of the group', async () => {
				await saveSpans(['alice', 'bob'], ['bob'], ['bob'], ['bob', 'alice'], ['carol']);

				const rows = await db!.getRepository(entity).find({ order: { date: 'ASC' } });
				const totals = (group: string) => rows.filter(row => row.group === group).map(row => row.___foo_total);
				assert.deepStrictEqual(totals('alice'), [1, 2]);
				assert.deepStrictEqual(totals('bob'), [1, 2, 3, 4]);
				assert.deepStrictEqual(totals('carol'), [1]);
			});
		});
	});

	describe('Unique increment', () => {
		const storedItems = (entity: typeof TestUniqueChartEntity.hour, column = 'unique_temp___foo') =>
			db!.getRepository(entity).find().then(rows => rows.map(row => row[column]));

		it('Can updates', async () => {
			await testUniqueChart.uniqueIncrement('alice');
			await testUniqueChart.uniqueIncrement('alice');
			await testUniqueChart.uniqueIncrement('bob');
			await testUniqueChart.save();

			const chartHours = await testUniqueChart.getChart('hour', 3, null);
			const chartDays = await testUniqueChart.getChart('day', 3, null);

			assert.deepStrictEqual(chartHours, {
				foo: [2, 0, 0],
			});

			assert.deepStrictEqual(chartDays, {
				foo: [2, 0, 0],
			});
		});

		it('Stores the items in the order they were added', async () => {
			for (const item of ['9abcdefghi', 'example.com', 'example.com', 'xn--eckwd4c7c.example:8443', '[2001:db8::1]:3000']) await testUniqueChart.uniqueIncrement(item);
			await testUniqueChart.save();
			for (const item of ['example.com', 'a_b.example']) await testUniqueChart.uniqueIncrement(item);
			await testUniqueChart.save();

			for (const [entity, span] of [[TestUniqueChartEntity.hour, 'hour'], [TestUniqueChartEntity.day, 'day']] as const) {
				assert.deepStrictEqual(await storedItems(entity), [['9abcdefghi', 'example.com', 'example.com', 'xn--eckwd4c7c.example:8443', '[2001:db8::1]:3000', 'a_b.example']]);
				assert.deepStrictEqual(await testUniqueChart.getChart(span, 1, null), { foo: [5] });
			}
		});

		it('Adds an item once to the hour and once to the day', async () => {
			await testUniqueChart.uniqueIncrement('alice');
			await testUniqueChart.save();

			clock.tick('01:00:00');

			for (const item of ['alice', 'bob']) await testUniqueChart.uniqueIncrement(item);
			await testUniqueChart.save();

			assert.deepStrictEqual(await storedItems(TestUniqueChartEntity.hour), [['alice'], ['alice', 'bob']]);
			assert.deepStrictEqual(await storedItems(TestUniqueChartEntity.day), [['alice', 'bob']]);
			assert.deepStrictEqual(await testUniqueChart.getChart('hour', 2, null), { foo: [2, 1] });
			assert.deepStrictEqual(await testUniqueChart.getChart('day', 1, null), { foo: [2] });
		});

		describe('Items with any characters', () => {
			const items = [
				'a\'b', 'a\'\'b', '\'', 'a"b', '"', 'a\\b', '\\', 'a\\\'b', 'a{b}', '{}', 'a,b', ',', '"},{"',
				'NULL', '', ' a b ', 'a:id', ':id', 'a::text', '$1', '%_', '日本語', '🍣', 'a\nb',
			];

			it('Stores each of them as one item', async () => {
				for (const item of items) await testUniqueChart.uniqueIncrement(item);
				await testUniqueChart.save();
				// The stored items must be recognized when they come again.
				for (const item of [...items, 'last']) await testUniqueChart.uniqueIncrement(item);
				await testUniqueChart.save();

				for (const [entity, span] of [[TestUniqueChartEntity.hour, 'hour'], [TestUniqueChartEntity.day, 'day']] as const) {
					assert.deepStrictEqual(await storedItems(entity), [[...items, 'last']]);
					assert.deepStrictEqual(await testUniqueChart.getChart(span, 1, null), { foo: [items.length + 1] });
				}
			});

			it.each(items)('Stores %j on its own', async item => {
				await testUniqueChart.uniqueIncrement(item);
				await testUniqueChart.save();

				assert.deepStrictEqual(await storedItems(TestUniqueChartEntity.hour), [[item]]);
				assert.deepStrictEqual(await storedItems(TestUniqueChartEntity.day), [[item]]);
			});

			it('Keeps the items of two counters apart', async () => {
				for (const item of items) await testIntersectionChart.addA(item);
				for (const item of ['only b', ...items.slice(0, 5)]) await testIntersectionChart.addB(item);
				await testIntersectionChart.save();

				for (const [entity, span] of [[TestIntersectionChartEntity.hour, 'hour'], [TestIntersectionChartEntity.day, 'day']] as const) {
					assert.deepStrictEqual(await storedItems(entity, 'unique_temp___a'), [items]);
					assert.deepStrictEqual(await storedItems(entity, 'unique_temp___b'), [['only b', ...items.slice(0, 5)]]);
					assert.deepStrictEqual(await testIntersectionChart.getChart(span, 1, null), { a: [items.length], b: [6], aAndB: [5] });
				}
			});
		});

		describe('Intersection', () => {
			it('条件が満たされていない場合はカウントされない', async () => {
				await testIntersectionChart.addA('alice');
				await testIntersectionChart.addA('bob');
				await testIntersectionChart.addB('carol');
				await testIntersectionChart.save();
	
				const chartHours = await testIntersectionChart.getChart('hour', 3, null);
				const chartDays = await testIntersectionChart.getChart('day', 3, null);
	
				assert.deepStrictEqual(chartHours, {
					a: [2, 0, 0],
					b: [1, 0, 0],
					aAndB: [0, 0, 0],
				});
	
				assert.deepStrictEqual(chartDays, {
					a: [2, 0, 0],
					b: [1, 0, 0],
					aAndB: [0, 0, 0],
				});
			});

			it('条件が満たされている場合にカウントされる', async () => {
				await testIntersectionChart.addA('alice');
				await testIntersectionChart.addA('bob');
				await testIntersectionChart.addB('carol');
				await testIntersectionChart.addB('alice');
				await testIntersectionChart.save();
	
				const chartHours = await testIntersectionChart.getChart('hour', 3, null);
				const chartDays = await testIntersectionChart.getChart('day', 3, null);
	
				assert.deepStrictEqual(chartHours, {
					a: [2, 0, 0],
					b: [2, 0, 0],
					aAndB: [1, 0, 0],
				});
	
				assert.deepStrictEqual(chartDays, {
					a: [2, 0, 0],
					b: [2, 0, 0],
					aAndB: [1, 0, 0],
				});
			});
		});
	});

	describe('Clean', () => {
		it('Empties the items of the rows one to three days old and nothing else', async () => {
			const entities = [TestIntersectionChartEntity.hour, TestIntersectionChartEntity.day];
			const storedRows = () => Promise.all(entities.map(entity => db!.getRepository(entity).find({ order: { date: 'ASC' } })));
			const now = () => Math.floor(Date.now() / 1000);
			const day = 24 * 60 * 60;

			// Rows with items of both counters, of one of them, and of the other.
			const saves = [['a', 'b'], ['a'], ['b']];
			for (let i = 0; i < 18; i++) {
				if (saves[i % 3].includes('a')) await testIntersectionChart.addA(`a${i}`);
				if (saves[i % 3].includes('b')) await testIntersectionChart.addB(`b${i}`);
				await testIntersectionChart.save();
				clock.tick('08:00:00');
			}

			// In the hour table, the second run meets rows that the first one emptied.
			for (let run = 0; run < 2; run++) {
				const before = await storedRows();
				const inWindow = (row: typeof before[number][number]) => row.date > now() - (3 * day) && row.date < now() - day;
				for (const rows of before) {
					assert.ok(rows.some(row => inWindow(row) && row.unique_temp___a.length + row.unique_temp___b.length > 0));
					assert.ok(rows.some(row => !inWindow(row) && row.unique_temp___a.length + row.unique_temp___b.length > 0));
				}

				await testIntersectionChart.clean();

				assert.deepStrictEqual(await storedRows(), before.map(rows => rows.map(row => inWindow(row) ? { ...row, unique_temp___a: [], unique_temp___b: [] } : row)));
				clock.tick('24:00:00');
			}
		});
	});

	describe('Resync', () => {
		it('Can resync', async () => {
			testChart.total = 1;

			await testChart.resync();

			const chartHours = await testChart.getChart('hour', 3, null);
			const chartDays = await testChart.getChart('day', 3, null);

			assert.deepStrictEqual(chartHours, {
				foo: {
					dec: [0, 0, 0],
					inc: [0, 0, 0],
					total: [1, 0, 0],
				},
			});

			assert.deepStrictEqual(chartDays, {
				foo: {
					dec: [0, 0, 0],
					inc: [0, 0, 0],
					total: [1, 0, 0],
				},
			});
		});

		it('Can resync (2)', async () => {
			await testChart.increment();
			await testChart.save();

			clock.tick('01:00:00');

			testChart.total = 100;

			await testChart.resync();

			const chartHours = await testChart.getChart('hour', 3, null);
			const chartDays = await testChart.getChart('day', 3, null);

			assert.deepStrictEqual(chartHours, {
				foo: {
					dec: [0, 0, 0],
					inc: [0, 1, 0],
					total: [100, 1, 0],
				},
			});

			assert.deepStrictEqual(chartDays, {
				foo: {
					dec: [0, 0, 0],
					inc: [1, 0, 0],
					total: [100, 0, 0],
				},
			});
		});
	});
});
