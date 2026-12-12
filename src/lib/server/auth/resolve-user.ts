import type { D1Database } from '@cloudflare/workers-types';
import { getDb } from '../db';
import type { AccessIdentity, UserIdentity } from '../domain/identity';
import { UserRepository } from '../repositories/user-repository';
import type { InvitationMailer } from '../services/invitation-mailer';
import { MemberService } from '../services/member-service';

/** What a request carries once Access has named someone: an admitted user, or a stranger. */
export type Admission =
	{ user: UserIdentity; notAdmitted: null } | { user: null; notAdmitted: AccessIdentity };

export interface ResolveOptions {
	/** The user's id when no database is bound. */
	fallbackId: string;
	/**
	 * Who owns the install while `install_meta` has no row: the dev bypass identity on a local host,
	 * so a fresh local database can be used without running setup; null everywhere else, so an
	 * install that has not been set up admits only members and invitees (ADR-034).
	 */
	fallbackOwnerEmail: string | null;
	now?: Date;
	/** Where inviters are told their invitation was taken up; absent where nothing can send. */
	mailer?: InvitationMailer;
	/** Runs the notice after the response (`ExecutionContext.waitUntil`); without it the notice is awaited. */
	runInBackground?: (work: Promise<unknown>) => void;
	correlationId?: string;
	/**
	 * When the validated Access token expires, in epoch milliseconds. A cached admission never
	 * outlives it. Absent only on the dev bypass, which has no token.
	 */
	tokenExpiresAtMs?: number;
}

export const ADMISSION_CACHE_TTL_MS = 60_000;
const ADMISSION_CACHE_MAX_ENTRIES = 500;

/** The cacheable part of an admission: everything except `isInstallOwner`, re-read each request. */
type CacheableUser = Omit<UserIdentity, 'isInstallOwner'>;

interface CachedAdmission {
	/** Without `pictureUrl`, which comes from the token each time and is not a reason to re-read. */
	user: CacheableUser;
	/** What Access said when this was computed; a different email or name means a fresh read. */
	email: string;
	name: string | null | undefined;
	expiresAtMs: number;
}

/**
 * Admitted sign-ins only, per isolate, keyed by Access `sub`. Admission is the one lookup every
 * request repeats; tree membership, role and the private-people grant are deliberately not here,
 * services re-read them per request (`requireTreeScope`), so a role change or removal bites at once.
 *
 * `isInstallOwner` is not cached either, only re-read from `install_meta` on every request (below):
 * ownership is handed over out-of-band from the operator's CLI, with no route that could clear a
 * cache, so a cached owner would keep install-wide admin for up to the TTL.
 *
 * What it costs: a refusal is never cached and a request that redeems an invitation or creates the
 * row always runs fresh, but pending invitations are only seen on a fresh read. So someone already
 * admitted who is invited to a SECOND tree gets it up to `ADMISSION_CACHE_TTL_MS` later, and a
 * member removed from their last tree can still be admitted by an isolate for up to the same time.
 * Both are accepted: tree access itself is never served from here.
 */
const admissionCache = new Map<string, CachedAdmission>();

/** Drops one person's cached admission, so this isolate's next request for them reads fresh. */
export function forgetAdmission(accessSub: string): void {
	admissionCache.delete(accessSub);
}

/** For tests: starts every case from an empty cache. */
export function resetAdmissionCache(): void {
	admissionCache.clear();
}

function rememberAdmission(accessSub: string, entry: CachedAdmission): void {
	admissionCache.delete(accessSub);
	if (admissionCache.size >= ADMISSION_CACHE_MAX_ENTRIES) {
		// Map keeps insertion order, so the first key is the oldest.
		const oldest = admissionCache.keys().next();
		if (!oldest.done) admissionCache.delete(oldest.value);
	}
	admissionCache.set(accessSub, entry);
}

/** The token's expiry caps the entry, so a cached admission cannot outlast the sign-in it came from. */
function admissionExpiryMs(nowMs: number, tokenExpiresAtMs: number | undefined): number {
	const expiresAtMs = nowMs + ADMISSION_CACHE_TTL_MS;
	return tokenExpiresAtMs === undefined ? expiresAtMs : Math.min(expiresAtMs, tokenExpiresAtMs);
}

/**
 * Turns who Access says someone is into Epoch's user, or into a stranger it turns away. Both ways in
 * come through here, a validated Access token and the local dev bypass, so they cannot differ in
 * who is admitted.
 *
 * With no database bound (a unit test, a bare preview) there is nothing to check against, and the
 * identity is used as it is under `fallbackId`.
 */
export async function resolveUser(
	d1: D1Database | undefined,
	identity: AccessIdentity,
	options: ResolveOptions
): Promise<Admission> {
	if (!d1) {
		return {
			user: {
				id: options.fallbackId,
				accessSub: identity.accessSub,
				email: identity.email,
				name: identity.name
			},
			notAdmitted: null
		};
	}
	const now = options.now ?? new Date();
	const db = getDb(d1);
	const users = new UserRepository(db);
	// One read for every signed-in request outside the admission cache, but never cached itself
	// (see above): a handover must bite on the next request, not up to a minute later. The same
	// answer admits below, so the miss path does not read `install_meta` twice.
	const ownerEmail = await users.findInstallOwnerEmail(options.fallbackOwnerEmail);
	const isInstallOwner = ownerEmail !== null && identity.email.trim().toLowerCase() === ownerEmail;
	const cached = admissionCache.get(identity.accessSub);
	if (
		cached &&
		cached.expiresAtMs > now.getTime() &&
		cached.email === identity.email &&
		cached.name === identity.name
	) {
		return {
			user: {
				...cached.user,
				isInstallOwner,
				...(identity.pictureUrl && { pictureUrl: identity.pictureUrl })
			},
			notAdmitted: null
		};
	}
	const admitted = await users.admitFromAccess(
		identity,
		options.fallbackOwnerEmail,
		now,
		ownerEmail
	);
	if (admitted) {
		const { joined, ...user } = admitted;
		// Not when the row was just made or invitations were just taken up: those paths must run
		// fresh each time they apply, and a hit must never claim `isNewUser`.
		if (!user.isNewUser && joined.length === 0) {
			// `pictureUrl` comes from the token and `isInstallOwner` is re-read each request, so
			// neither belongs in the cache; the rest is stable until the email or name changes.
			rememberAdmission(identity.accessSub, {
				user: { id: user.id, accessSub: user.accessSub, email: user.email, name: user.name },
				email: identity.email,
				name: identity.name,
				expiresAtMs: admissionExpiryMs(now.getTime(), options.tokenExpiresAtMs)
			});
		}
		if (joined.length > 0) {
			const notifying = new MemberService(db, undefined, options.mailer).notifyInvitersOfJoin(
				user,
				joined,
				options.correlationId
			);
			if (options.runInBackground) options.runInBackground(notifying);
			else await notifying;
		}
		return { user, notAdmitted: null };
	}
	return {
		user: null,
		notAdmitted: { accessSub: identity.accessSub, email: identity.email, name: identity.name }
	};
}
