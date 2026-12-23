import { jest } from '@jest/globals';
import Logger from '@/logger.js';

describe('Logger', () => {
	const { NODE_ENV } = process.env;
	afterEach(() => { process.env.NODE_ENV = NODE_ENV; });

	it('builds a debug message only when debug messages are logged', () => {
		const message = jest.fn(() => 'message');
		new Logger('test').debug(message);
		expect(message).toHaveBeenCalledTimes(1);
		process.env.NODE_ENV = 'production';
		new Logger('test').debug(message);
		new Logger('test').createSubLogger('sub').debug(message);
		expect(message).toHaveBeenCalledTimes(1);
	});
});
