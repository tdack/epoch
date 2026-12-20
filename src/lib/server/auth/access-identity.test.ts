import { describe, expect, it } from 'vitest';
import { generateSigningKeys, signToken } from 'sveltekit-cf-access/testing';
import { accessIdentity, DEV_BYPASS_SUB } from './access-identity';

const none = () => undefined;

describe('accessIdentity', () => {
	it('takes a person as Access named them, falling back to the email for a missing name', async () => {
		const token = await signToken(await generateSigningKeys(), { email: 'ann@example.com' });
		expect(
			accessIdentity({ kind: 'user', email: 'ann@example.com', sub: 's1' }, token, none)
		).toEqual({ accessSub: 's1', email: 'ann@example.com', name: 'ann' });
	});

	it('reads the Google picture Access nests under `custom`', async () => {
		// Only the payload is read: the package has verified the signature before this runs.
		const part = (value: object) => btoa(JSON.stringify(value)).replace(/=+$/, '');
		const token = `${part({ alg: 'RS256' })}.${part({ custom: { picture: 'https://pics.example/a.jpg' } })}.sig`;
		expect(
			accessIdentity({ kind: 'user', email: 'a@x.test', sub: 's', name: 'A' }, token, none)
		).toMatchObject({ pictureUrl: 'https://pics.example/a.jpg' });
	});

	it('lets the dev bypass take a second identity from `x-dev-user-*`, keeping the old default sub', () => {
		const bypass = { kind: 'bypass', email: 'dev@epoch.local' } as const;
		expect(accessIdentity(bypass, undefined, none)).toEqual({
			accessSub: DEV_BYPASS_SUB,
			email: 'dev@epoch.local',
			name: 'Local Developer'
		});
		const second = { 'x-dev-user-sub': 'v', 'x-dev-user-email': 'v@epoch.test' } as Record<
			string,
			string
		>;
		expect(accessIdentity(bypass, undefined, (name) => second[name])).toMatchObject({
			accessSub: 'v',
			email: 'v@epoch.test'
		});
	});

	it('admits no service token, since no member is one', () => {
		expect(accessIdentity({ kind: 'service', commonName: 'c.access' }, undefined, none)).toBeNull();
	});
});
