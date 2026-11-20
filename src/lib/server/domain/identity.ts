import type { TreeRole } from '../../shared/roles';
import type { RequestReads } from './request-reads';

export interface UserIdentity {
	id: string; // Internal User ID (UUID)
	accessSub: string; // Cloudflare Access Subject identifier
	email: string;
	name?: string | null;
	/**
	 * Decided once, when the request is admitted (ADR-034), so a service need not know about the dev
	 * bypass. Absent means not the owner: a context built anywhere else fails closed.
	 */
	isInstallOwner?: boolean;
	/**
	 * True only for `PUBLIC_VISITOR`: someone nobody identified, let in to read the public tree
	 * (ADR-041). Absent means a real user.
	 */
	isPublicVisitor?: boolean;
	/**
	 * The Google picture Access put in this request's token, if the IdP is set to send one. Never
	 * stored: it is only the address to copy the image from, and it expires.
	 */
	pictureUrl?: string | null;
	/** True on the one request that created this `users` row: the only time the picture is copied unasked. */
	isNewUser?: boolean;
}

/**
 * Who the hook stands in for an anonymous reader of the public tree. It never gets a `users` row,
 * and its id matches no membership, so the only door it can use is the tree being public.
 */
export const PUBLIC_VISITOR: UserIdentity = {
	id: 'public-visitor',
	accessSub: 'public-visitor',
	email: '',
	name: null,
	isInstallOwner: false,
	isPublicVisitor: true
};

/** Who Access says someone is, before Epoch has decided whether to admit them. */
export interface AccessIdentity {
	accessSub: string;
	email: string;
	name?: string | null;
	pictureUrl?: string | null;
}

export interface TreeMembership {
	id: string;
	treeId: string;
	userId: string;
	role: TreeRole;
	/** The person this member is in the tree, if linked (ADR-075); no foreign key, so it may be stale. */
	selfPersonId: string | null;
	/** A manager's grant to read private people (ADR-015); only a viewer or contributor needs it. */
	canSeePrivate: boolean;
	createdAt: Date;
	updatedAt: Date;
}

export interface AuthenticatedContext {
	user: UserIdentity;
	correlationId: string;
	/**
	 * Shared by everything one request does, so a tree's membership and settings are read once.
	 * Absent for jobs and anything else with no request: every read is then fresh.
	 */
	reads?: RequestReads;
}
