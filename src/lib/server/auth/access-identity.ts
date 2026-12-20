import type { AccessPrincipal } from 'sveltekit-cf-access';
import type { AccessIdentity } from '../domain/identity';

/** The bypass's subject when no `x-dev-user-sub` is given; existing local databases are keyed by it. */
export const DEV_BYPASS_SUB = 'dev-local-user';

/**
 * Who `sveltekit-cf-access` verified, as the identity Epoch admits or turns away; null for a service
 * token, since Epoch has no member that is not a person.
 *
 * `token` must be the one the package verified (`readAccessJwt` with the cookie): only its
 * `custom.picture` claim is read, which the package's principal does not carry. `devValue` reads a
 * request header, or a cookie of the same name, and is consulted only for the dev bypass.
 */
export function accessIdentity(
	access: AccessPrincipal,
	token: string | undefined,
	devValue: (name: string) => string | undefined
): AccessIdentity | null {
	if (access.kind === 'service') return null;
	if (access.kind === 'bypass') {
		// The package grants `bypass` only in a dev build on a loopback host, so nothing deployed
		// reads these.
		return {
			accessSub: devValue('x-dev-user-sub') || DEV_BYPASS_SUB,
			email: devValue('x-dev-user-email') || access.email,
			name: devValue('x-dev-user-name') || 'Local Developer'
		};
	}
	const picture = token ? pictureClaim(token) : undefined;
	return {
		accessSub: access.sub,
		email: access.email,
		name: access.name || access.email.split('@')[0],
		...(picture && { pictureUrl: picture })
	};
}

/** The Google IdP's `picture`, which Access nests under `custom`; undefined when absent or unreadable. */
function pictureClaim(token: string): string | undefined {
	try {
		const payload = token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/');
		const claims = JSON.parse(
			new TextDecoder().decode(Uint8Array.from(atob(payload), (c) => c.charCodeAt(0)))
		);
		const picture = claims?.custom?.picture;
		return typeof picture === 'string' ? picture : undefined;
	} catch {
		return undefined;
	}
}
