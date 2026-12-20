import type { RequestEvent } from '@sveltejs/kit';
import type { Handle } from '@sveltejs/kit/hooks';
import { readAccessJwt } from 'sveltekit-cf-access';
import { accessHandle } from 'sveltekit-cf-access/sveltekit';
import { getPlatformBindings, type PlatformBindings } from '#lib/server/platform.js';
import { countingD1, type D1Counts } from '#lib/server/db/counting-d1.js';
import { accessIdentity } from '#lib/server/auth/access-identity.js';
import { WorkersInvitationMailer } from '#lib/server/email/workers-invitation-mailer.js';
import { isDevBuild } from '#lib/server/auth/dev-build.js';
import { resolveUser } from '#lib/server/auth/resolve-user.js';
import {
	notAdmittedOutcome,
	isPublicTreeSegment,
	LOGIN_PATH,
	publicReadAccess,
	signedOutRedirect,
	VERIFY_PATH
} from '#lib/server/auth/public-routes.js';
import { isPublicPassValid, PUBLIC_PASS_COOKIE } from '#lib/server/auth/public-pass.js';
import { NotAdmittedError, UnauthorizedError } from '#lib/server/domain/errors.js';
import { VISITOR_REFUSED_MESSAGE } from '#lib/server/http/handler.js';
import { PUBLIC_VISITOR } from '#lib/server/domain/identity.js';
import { getDb } from '#lib/server/db/index.js';
import { ProfileService } from '#lib/server/services/profile-service.js';
import { PublicTreeService } from '#lib/server/services/public-tree-service.js';
import { TreeRepository } from '#lib/server/repositories/tree-repository.js';
import {
	appOrigin,
	classifyHost,
	treeHostConfig,
	treeHostRoute
} from '#lib/server/http/tree-host.js';
import { errorResponse } from '#lib/server/http/error-response.js';
import { enforceRateLimit } from '#lib/server/http/rate-limit.js';
import { applySecurityHeaders } from '#lib/server/http/security-headers.js';
import {
	isSchemaCurrent,
	SCHEMA_NOT_MIGRATED_CODE,
	SCHEMA_NOT_MIGRATED_MESSAGE
} from '#lib/server/db/schema-status.js';
import { RequestReads } from '#lib/server/domain/request-reads.js';
import { Logger } from '#lib/server/logging/logger.js';

const handleRequest: Handle = async ({ event, resolve }) => {
	const correlationId = event.request.headers.get('x-correlation-id') || crypto.randomUUID();
	event.locals.correlationId = correlationId;
	event.locals.reads = new RequestReads();
	event.locals.user = null;
	event.locals.notAdmitted = null;
	event.locals.hostTree = null;

	// Every D1 call this request makes is counted for the request log line (ADR-085), so production
	// shows what a page costs. The binding is wrapped, never replaced: a proxy over the env changes
	// only `DB`, since spreading the runtime's env object is not guaranteed to copy its bindings.
	const { env: bindings, counts: d1Counts } = withCountedDb(getPlatformBindings());

	// Populate event.platform for SvelteKit handlers expecting platform.env
	const mutableEvent = event as {
		platform?: { env?: unknown; context?: unknown; caches?: unknown };
	};
	if (!mutableEvent.platform) {
		mutableEvent.platform = { env: bindings, context: {}, caches: globalThis.caches };
	} else {
		// A fresh platform object, so the shared env the runtime handed in is never mutated.
		const given = mutableEvent.platform.env as PlatformBindings | undefined;
		mutableEvent.platform = {
			...mutableEvent.platform,
			env: given ? withCountedDb(given, d1Counts).env : bindings
		};
	}

	// Migrations under drizzle/ are the only schema source. Say so plainly instead of letting the
	// first query fail with `no such table`.
	if (bindings.DB && !(await isSchemaCurrent(bindings.DB))) {
		const isApi = event.url.pathname.startsWith('/api/');
		return isApi
			? Response.json(
					{ error: SCHEMA_NOT_MIGRATED_MESSAGE, code: SCHEMA_NOT_MIGRATED_CODE },
					{ status: 503, headers: { 'x-correlation-id': correlationId } }
				)
			: new Response(SCHEMA_NOT_MIGRATED_MESSAGE, {
					status: 503,
					headers: {
						'content-type': 'text/plain; charset=utf-8',
						'x-correlation-id': correlationId
					}
				});
	}

	const requestLogger = new Logger({
		correlationId,
		path: event.url.pathname,
		method: event.request.method
	});

	// A tree host (`dacks.example.com`) shows one tree. It is settled before anyone is identified, so
	// that an anonymous `/` on the public tree's host opens the tree rather than the splash, and a
	// label that names no tree gets the same bare 404 whoever asks.
	const hostConfig = treeHostConfig(bindings as Parameters<typeof treeHostConfig>[0]);
	const host = classifyHost(event.url.hostname, hostConfig);
	if (host.kind !== 'app') {
		// One indexed read, never cached, so turning the subdomain off takes effect on the next request.
		const tree =
			host.kind === 'tree' && bindings.DB
				? await new TreeRepository(getDb(bindings.DB)).findOnSubdomain(host.label)
				: null;
		if (!tree || !hostConfig) return notFound(correlationId);
		const route = treeHostRoute(event.url, tree);
		if (route.action === 'not-found') return notFound(correlationId);
		if (route.action === 'redirect' || route.action === 'app') {
			const location =
				route.action === 'app'
					? `${appOrigin(event.url, hostConfig)}${route.path}`
					: route.location;
			return new Response(null, {
				status: 302,
				headers: { location, 'x-correlation-id': correlationId }
			});
		}
		event.locals.hostTree = { ...tree, appOrigin: appOrigin(event.url, hostConfig) };
	}

	// The package has already verified the token (or the dev bypass) and refused cross-origin writes;
	// what remains here is Epoch's own question of whether that person is admitted (ADR-034).
	const access = event.locals.access;
	const isBypass = access?.kind === 'bypass';
	// Optional paths read an invalid token as signed out. Someone who still carries the cookie has
	// signed in before, so a page load sends them to `/login`, where Access can renew it unasked.
	const token = readAccessJwt(event.request, { cookie: true });
	const hasInvalidToken = access === null && token !== undefined;
	if (hasInvalidToken) requestLogger.warn('Cloudflare Access token was not accepted');

	// Only the bypass may stand in for setup: anywhere else, an install with no owner recorded admits
	// members and invitees only, never whoever signs in first (ADR-034).
	const fallbackOwnerEmail = isBypass ? access.email : null;

	// After the response, so telling an inviter never delays the invitee's first page.
	const executionContext = (event.platform as { context?: ExecutionContext } | undefined)?.context;
	const inviterNotice = {
		mailer: WorkersInvitationMailer.fromEnv(event.platform?.env, event.url.origin),
		runInBackground: executionContext?.waitUntil
			? (work: Promise<unknown>) => executionContext.waitUntil(work)
			: undefined,
		correlationId
	};

	// A header, or the same name as a cookie: a page's server-side loads call the API with
	// `event.fetch`, which forwards cookies but not custom headers, so a second dev identity needs the
	// cookie to be the same user on the server render as in the browser.
	const devValue = (name: string) =>
		event.request.headers.get(name) || event.cookies.get(name) || undefined;
	const identity = access ? accessIdentity(access, token, devValue) : null;
	if (identity) {
		// A D1 hiccup here is not a bad sign-in, so it must not send the person to `/login` or answer 401.
		let admission: Awaited<ReturnType<typeof resolveUser>>;
		try {
			admission = await resolveUser(bindings.DB, identity, {
				fallbackId: isBypass ? 'dev-user-id' : crypto.randomUUID(),
				fallbackOwnerEmail,
				...inviterNotice
			});
		} catch (err: unknown) {
			requestLogger.error('User lookup failed', {
				error: err instanceof Error ? err.message : String(err)
			});
			if (!event.url.pathname.startsWith('/api/')) throw err;
			return Response.json(
				{ error: 'The service is temporarily unavailable', code: 'USER_LOOKUP_FAILED' },
				{ status: 503, headers: { 'x-correlation-id': correlationId } }
			);
		}
		event.locals.user = admission.user;
		event.locals.notAdmitted = admission.notAdmitted;

		// Only on the request that created the row: the copy is a one-off, so a person who later
		// removes their picture is not handed it back on every sign-in. After the response, so a
		// slow or failing Google fetch never delays or breaks the page.
		const newUser = admission.user;
		if (newUser?.isNewUser && newUser.pictureUrl && bindings.DB && bindings.MEDIA_BUCKET) {
			executionContext?.waitUntil?.(
				new ProfileService(getDb(bindings.DB)).importForNewUser(newUser, bindings.MEDIA_BUCKET)
			);
		}
	}

	// The one public tree (ADR-041) is read by whoever asks. Stamping the visitor here does not grant
	// any read by itself: an API handler refuses the visitor (403) unless its GET opts in (the media route, which is
	// hand-rolled, uses its own read guard instead), and an
	// opted-in tree route refuses every tree but the public one, so the lookup below only decides
	// whether a tree page is served. The lookup is one indexed read, made only for an anonymous
	// request on a tree page and never cached, so making the tree private takes effect on the next
	// request. The bypass is excluded so a local developer stays themself.
	const publicRead = isBypass
		? null
		: publicReadAccess({
				pathname: event.url.pathname,
				method: event.request.method,
				hasToken: Boolean(token),
				hasUser: event.locals.user !== null
			});
	if (publicRead && bindings.DB) {
		const isPublicRead =
			publicRead.kind === 'api' ||
			isPublicTreeSegment(
				await new PublicTreeService(getDb(bindings.DB)).current(),
				publicRead.treeId
			);
		if (isPublicRead) {
			event.locals.user = PUBLIC_VISITOR;
			// Anyone can ask, and each page costs several D1 reads, so one address is capped.
			try {
				await enforceRateLimit({
					binding: bindings.PUBLIC_READ_RATE_LIMIT,
					bindingName: 'PUBLIC_READ_RATE_LIMIT',
					key: event.request.headers.get('cf-connecting-ip') ?? 'unknown',
					message: 'Too many requests; try again in a minute'
				});
			} catch (err) {
				return errorResponse(err, 'Failed to read the public tree');
			}
			// With a site key set, only a reader who solved the challenge gets in (ADR-084). A missing
			// secret refuses everyone rather than serving the tree ungated.
			const secret = bindings.TURNSTILE_SECRET;
			const hasPass =
				!bindings.TURNSTILE_SITE_KEY ||
				(Boolean(secret) &&
					(await isPublicPassValid(event.cookies.get(PUBLIC_PASS_COOKIE), secret!)));
			if (!hasPass && publicRead.kind === 'api') {
				// A 403 like any refused visitor (ADR-052): a 401 would start a sign-in.
				const refusal = errorResponse(new UnauthorizedError(VISITOR_REFUSED_MESSAGE), 'Forbidden');
				refusal.headers.set('x-correlation-id', correlationId);
				return refusal;
			}
			if (!hasPass) {
				const next = encodeURIComponent(event.url.pathname + event.url.search);
				return new Response(null, {
					status: 303,
					headers: { location: `${VERIFY_PATH}?next=${next}`, 'x-correlation-id': correlationId }
				});
			}
		}
	}

	// Someone Access named but Epoch does not admit has no user, so nothing past here would serve
	// them anyway; this says so plainly, before the signed-out rules would send a page load to the
	// splash and an API call to a 401 that invites signing in again.
	const turnAway = notAdmittedOutcome({
		pathname: event.url.pathname,
		method: event.request.method,
		isDataRequest: event.isDataRequest,
		isNotAdmitted: event.locals.notAdmitted !== null
	});
	if (turnAway?.status === 303) {
		return new Response(null, {
			status: 303,
			headers: { location: turnAway.location, 'x-correlation-id': correlationId }
		});
	}
	if (turnAway?.status === 403) {
		const refusal = errorResponse(new NotAdmittedError(), 'Not admitted');
		refusal.headers.set('x-correlation-id', correlationId);
		return refusal;
	}

	// Only `/login` sits behind Access, so every other path reaches the Worker signed out and this
	// is the gate. A page load goes to the splash (or to `/login` when a token failed validation);
	// an API call keeps its 401.
	const redirectTo = signedOutRedirect({
		pathname: event.url.pathname,
		search: event.url.search,
		method: event.request.method,
		isDataRequest: event.isDataRequest,
		hasUser: event.locals.user !== null,
		hasInvalidToken
	});
	if (redirectTo) {
		return new Response(null, {
			status: 303,
			headers: { location: redirectTo, 'x-correlation-id': correlationId }
		});
	}

	const startedAt = Date.now();
	const response = await resolve(event);
	response.headers.set('x-correlation-id', correlationId);
	// Everything served to the anonymous reader stays out of search indexes (ADR-041).
	if (event.locals.user?.isPublicVisitor) response.headers.set('x-robots-tag', 'noindex');
	// One line per request, so Workers Observability can find a person's requests by `context.user`;
	// route errors are logged without context, and the correlation id joins them to this line.
	const user = event.locals.user;
	requestLogger
		.child(
			user && !user.isPublicVisitor
				? { user: user.email, sub: user.accessSub, userId: user.id }
				: {}
		)
		.info('request', {
			status: response.status,
			durationMs: Date.now() - startedAt,
			...(d1Counts && { d1Statements: d1Counts.statements, d1RoundTrips: d1Counts.roundTrips })
		});
	return response;
};

/**
 * The env with its `DB` counted into `counts` (a fresh pair when none is given), so the hook's own
 * reads and every route's add to one tally. Without a `DB` it is returned as it is.
 */
function withCountedDb(
	env: PlatformBindings,
	counts?: D1Counts | null
): { env: PlatformBindings; counts: D1Counts | null } {
	if (!env.DB) return { env, counts: counts ?? null };
	const counted = countingD1(env.DB, counts ?? undefined);
	const wrapped = new Proxy(env, {
		get: (target, prop, receiver) =>
			prop === 'DB' ? counted.db : Reflect.get(target, prop, receiver)
	});
	return { env: wrapped, counts: counted.counts };
}

/** A bare 404 for a tree host that serves nothing here: it names nothing, so it cannot tell what exists. */
function notFound(correlationId: string): Response {
	return new Response('Not found', {
		status: 404,
		headers: { 'content-type': 'text/plain; charset=utf-8', 'x-correlation-id': correlationId }
	});
}

/**
 * Shape B of `sveltekit-cf-access` (ADR-086): only `/login` must carry an Access token; every other
 * path reads the `CF_Authorization` cookie when present and is otherwise anonymous. The package also
 * refuses every cross-origin POST, PUT, PATCH and DELETE, on every path, before Epoch sees it.
 * `isDevBuild`, not Kit's `dev`, gates the bypass: it is baked `false` into every `vite build`.
 */
const verifyAccess = accessHandle<RequestEvent>({
	env: () => getPlatformBindings(),
	bypassAllowed: isDevBuild,
	cookie: true,
	required: (url) => url.pathname === LOGIN_PATH
});

// Wraps every answer, including the package's refusals and the redirects above: the first response
// a visitor gets (the sign-in redirect) is where HSTS has to land.
// Chained by hand rather than with `sequence()`: neither hook passes resolve options, and
// `sequence()` needs Kit's request store, which the hook's unit tests do not run inside.
export const handle: Handle = async ({ event, resolve }) =>
	applySecurityHeaders(
		await verifyAccess({
			event,
			resolve: (verified) => handleRequest({ event: verified, resolve })
		}),
		event.url
	);
