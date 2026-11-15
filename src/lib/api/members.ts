import type { MemberRoleResponse, MembersResponse } from '#lib/shared/api-contracts.js';
import type { InvitationSentDto, MemberDto, MembersDto } from '#lib/shared/members.js';
import type { TreeRole } from '#lib/shared/roles.js';
import { call, json, path } from './client.js';

export type { InvitationSentDto, MemberDto, MembersDto };

export async function fetchMembers(
	treeId: string,
	fetcher: typeof fetch = fetch
): Promise<MembersDto> {
	return call<MembersResponse>(
		path`/api/trees/${treeId}/members`,
		{ method: 'GET' },
		'Failed to load the members',
		fetcher
	);
}

export async function inviteMemberApi(
	treeId: string,
	email: string,
	role: TreeRole
): Promise<InvitationSentDto> {
	return call(
		path`/api/trees/${treeId}/invitations`,
		json('POST', { email, role }),
		'Failed to send the invitation'
	);
}

export async function withdrawInvitationApi(treeId: string, invitationId: string): Promise<void> {
	await call(
		path`/api/trees/${treeId}/invitations/${invitationId}`,
		{ method: 'DELETE' },
		'Failed to withdraw the invitation'
	);
}

export async function changeMemberRoleApi(
	treeId: string,
	userId: string,
	role: TreeRole,
	version: number
): Promise<MemberDto> {
	return call<MemberRoleResponse>(
		path`/api/trees/${treeId}/members/${userId}`,
		json('PATCH', { role, version }),
		'Failed to change the role'
	);
}

export async function leaveTreeApi(treeId: string): Promise<void> {
	await call(path`/api/trees/${treeId}/leave`, { method: 'POST' }, 'Failed to leave the tree');
}

export async function removeMemberApi(
	treeId: string,
	userId: string,
	version: number
): Promise<void> {
	await call(
		path`/api/trees/${treeId}/members/${userId}` + `?version=${version}`,
		{ method: 'DELETE' },
		'Failed to remove the member'
	);
}

/** Which person a member is in this tree; `null` clears it. */
export async function setMemberPersonApi(
	treeId: string,
	userId: string,
	personId: string | null
): Promise<void> {
	await call(
		path`/api/trees/${treeId}/members/${userId}/person`,
		json('PUT', { personId }),
		'Failed to save who they are'
	);
}

/** Let a viewer or contributor read private people, or take that back. */
export async function setMemberPrivateAccessApi(
	treeId: string,
	userId: string,
	canSeePrivate: boolean
): Promise<void> {
	await call(
		path`/api/trees/${treeId}/members/${userId}/private-access`,
		json('PUT', { canSeePrivate }),
		'Failed to save private access'
	);
}
