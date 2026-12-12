import { describe, expect, it } from 'vitest';
import { privacyOf } from './privacy';

describe('privacyOf', () => {
	it('is visible when the record carries no flag', () => {
		expect(privacyOf()).toEqual({ isPrivate: false });
		expect(privacyOf(undefined)).toEqual({ isPrivate: false });
		expect(privacyOf({ id: 'x' })).toEqual({ isPrivate: false });
	});

	it('carries a true flag through, so a masked placeholder stays masked', () => {
		expect(privacyOf({ isPrivate: true })).toEqual({ isPrivate: true });
	});

	it('carries an explicit false through', () => {
		expect(privacyOf({ isPrivate: false })).toEqual({ isPrivate: false });
	});

	it('treats only the literal true as private', () => {
		expect(privacyOf({ isPrivate: 'yes' as unknown as boolean })).toEqual({ isPrivate: false });
	});
});
