import crypto from 'node:crypto';
import { jest } from '@jest/globals';
import { secureRndstr } from '@/misc/secure-rndstr.js';

const lower = '0123456789abcdefghijklmnopqrstuvwxyz';
const mixed = lower + 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
const source: { randomInt(max: number): number } = crypto;

describe('secureRndstr', () => {
	afterEach(() => {
		jest.restoreAllMocks();
	});

	it('defaults to 32 mixed-case alphanumeric characters', () => {
		expect(secureRndstr()).toMatch(/^[0-9a-zA-Z]{32}$/);
	});

	it.each([
		{ alphabet: false, chars: lower },
		{ alphabet: true, chars: mixed },
		{ alphabet: 'a-z', chars: 'a-z' },
	])('draws once per character over the entire alphabet ($alphabet)', ({ alphabet, chars }) => {
		let index = 0;
		const draw = jest.spyOn(source, 'randomInt').mockImplementation(() => index++);
		expect(secureRndstr(chars.length, alphabet)).toBe(chars);
		expect(draw.mock.calls).toEqual(Array.from(chars, () => [chars.length]));
	});

	it('allows zero length without drawing', () => {
		const draw = jest.spyOn(source, 'randomInt');
		expect(secureRndstr(0)).toBe('');
		expect(draw).not.toHaveBeenCalled();
	});

	it('selects whole code points from a literal alphabet', () => {
		expect(secureRndstr(2, '😀')).toBe('😀😀');
	});

	it.each([-1, 0.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1])('rejects length %s', length => {
		expect(() => secureRndstr(length)).toThrow(RangeError);
	});

	it('rejects an empty alphabet even for zero length', () => {
		expect(() => secureRndstr(0, '')).toThrow(RangeError);
	});
});
