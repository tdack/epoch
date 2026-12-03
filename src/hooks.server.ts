import type { Handle } from '@sveltejs/kit/hooks';
import { CF_ACCESS_TEAM_DOMAIN } from '$app/env/public';
import { CF_ACCESS_AUD, ACCESS_BYPASS_DEV } from '$app/env/private';
import { getPlatformBindings, type PlatformBindings } from '#lib/server/platform.js';
import { countingD1, type D1Counts } from '#lib/server/db/counting-d1.js';
import {
	extractAccessJwt,
	isDevBypassEnabled,
	isLocalHostname,
	validateAccessJwt
} from '#lib/server/auth/access.js';
import { WorkersInvitationMailer } from '#lib/server/email/workers-invitation-mailer.js';
import { isDevBuild } from '#lib/server/auth/dev-build.js';
import { resolveUser } from '#lib/server/auth/resolve-user.js';
import {
	notAdmittedOutcome,
	isPublicTreeSegment,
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

/** Who the dev bypass is without `x-dev-user-*`, and the install owner on a local database with no `install_meta` row. */
const DEV_BYPASS_EMAIL = 'developer@epoch.local';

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

	const token = extractAccessJwt(event.request);
	let hasInvalidToken = false;
	// Fail closed: the bypass needs an explicit opt-in (the flag is never inferred from NODE_ENV,
	// since the unbundled server build keeps runtime env checks and would otherwise open production),
	// a dev build (below), and a local hostname, because only `/login` sits behind Access: a flag
	// left set on a deployment would open every other path.
	// The binding fallback is kept on purpose: `npm run dev` and the Playwright run take the flag
	// from `.dev.vars` through it, and the build-time gate below makes it inert in a build.
	const isBypassFlagSet = isDevBypassEnabled(
		ACCESS_BYPASS_DEV,
		(bindings as { ACCESS_BYPASS_DEV?: string }).ACCESS_BYPASS_DEV
	);

	// Mirror the bypass flag: the build-time private env is the primary source, but the Worker
	// binding is a fallback for a deployment that wires the audience through `wrangler`/`.dev.vars`
	// alone. An empty result is not a skip: `validateAccessJwt` still fails closed on a non-dev token.
	const accessAud = CF_ACCESS_AUD || (bindings as { CF_ACCESS_AUD?: string }).CF_ACCESS_AUD;

	// Same fallback for the team domain: without it a deploy that supplies its config only through
	// bindings would clear the audience check and then fail here. An empty result still fails closed,
	// because `validateAccessJwt` refuses a token when the domain is absent.
	const accessTeamDomain =
		CF_ACCESS_TEAM_DOMAIN || (bindings as { CF_ACCESS_TEAM_DOMAIN?: string }).CF_ACCESS_TEAM_DOMAIN;
	// The build-time gate is `__EPOCH_DEV_SERVER__` (`command === 'serve'`), baked `false` into every
	// `vite build` and so immune to `NODE_ENV=development` on a build, where Vite's own DEV flag
	// follows `NODE_ENV` and would leave the bypass compiled in. That matters because the binding
	// fallback above is read at runtime: without a build-time gate, any deployed Worker that happens
	// to carry the variable would honour it.
	const allowDevBypass = isDevBuild && isBypassFlagSet && isLocalHostname(event.url.hostname);
	if (isBypassFlagSet && !allowDevBypass) {
		requestLogger.warn('ACCESS_BYPASS_DEV is set but ignored: not a dev build on a local host', {
			hostname: event.url.hostname
		});
	}

	// Only the bypass may stand in for setup: anywhere else, an install with no owner recorded admits
	// members and invitees only, never whoever signs in first (ADR-034).
	const fallbackOwnerEmail = allowDevBypass ? DEV_BYPASS_EMAIL : null;

	// After the response, so telling an inviter never delays the invitee's first page.
	const executionContext = (event.platform as { context?: ExecutionContext } | undefined)?.context;
	const inviterNotice = {
		mailer: WorkersInvitationMailer.fromEnv(event.platform?.env, event.url.origin),
		runInBackground: executionContext?.waitUntil
			? (work: Promise<unknown>) => executionContext.waitUntil(work)
			: undefined,
		correlationId
	};

	if (token) {
		let validated: Awaited<ReturnType<typeof validateAccessJwt>> | null = null;
		try {
			validated = await validateAccessJwt(token, {
				teamDomain: accessTeamDomain,
				aud: accessAud,
				allowDevBypass
			});
		} catch (err: unknown) {
			hasInvalidToken = true;
			requestLogger.warn('Cloudflare Access token validation failed', {
				error: err instanceof Error ? err.message : String(err)
			});
		}
		if (validated) {
			// Kept apart from validation: a D1 hiccup here is not a bad sign-in, so it must not send
			// the person to `/login` or answer 401.
			let admission: Awaited<ReturnType<typeof resolveUser>>;
			try {
				admission = await resolveUser(bindings.DB, validated, {
					fallbackId: validated.id || crypto.randomUUID(),
					fallbackOwnerEmail,
					// So a cached admission never outlives the sign-in it was computed under.
					tokenExpiresAtMs: validated.expiresAtMs,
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
			const context = (event.platform as { context?: ExecutionContext } | undefined)?.context;
			if (newUser?.isNewUser && newUser.pictureUrl && bindings.DB && bindings.MEDIA_BUCKET) {
				context?.waitUntil?.(
					new ProfileService(getDb(bindings.DB)).importForNewUser(newUser, bindings.MEDIA_BUCKET)
				);
			}
		}
	} else if (allowDevBypass) {
		// Development / test fallback when running locally without active Access tunnel
		// A header, or the same name as a cookie: a page's server-side loads call the API with `event.fetch`,
		// which forwards cookies but not custom headers, so a second dev identity needs the cookie to be
		// the same user on the server render as in the browser. Reachable only with the bypass on.
		const devValue = (name: string) => event.request.headers.get(name) || event.cookies.get(name);
		const devSub = devValue('x-dev-user-sub') || 'dev-local-user';
		const devEmail = devValue('x-dev-user-email') || DEV_BYPASS_EMAIL;
		const devName = devValue('x-dev-user-name') || 'Local Developer';

		const admission = await resolveUser(
			bindings.DB,
			{ accessSub: devSub, email: devEmail, name: devName },
			{ fallbackId: 'dev-user-id', fallbackOwnerEmail, ...inviterNotice }
		);
		event.locals.user = admission.user;
		event.locals.notAdmitted = admission.notAdmitted;
	}

	// The one public tree (ADR-041) is read by whoever asks. Stamping the visitor here does not grant
	// any read by itself: an API handler refuses the visitor (403) unless its GET opts in (the media route, which is
	// hand-rolled, uses its own read guard instead), and an
	// opted-in tree route refuses every tree but the public one, so the lookup below only decides
	// whether a tree page is served. The lookup is one indexed read, made only for an anonymous
	// request on a tree page and never cached, so making the tree private takes effect on the next
	// request. The bypass is excluded so a local developer stays themself.
	const publicRead = allowDevBypass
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

// Wraps every answer, including the redirects above: the first response a visitor gets (the sign-in
// redirect) is where HSTS has to land.
export const handle: Handle = async (input) =>
	applySecurityHeaders(await handleRequest(input), input.event.url);
