/**
 * Privacy placeholder carried by every record DTO. The policy (living people, per-record
 * restrictions, relationship privacy) lives in `server/domain/living-state.ts` and
 * `server/domain/privacy-mask.ts`; DTOs spread {@link privacyOf} to carry the flag their source set,
 * so the record is masked once, where its rows are read, rather than again in every DTO.
 */

export interface PrivacyFlag {
	/** True when the viewer may not see the record's details. */
	isPrivate: boolean;
}

/**
 * The flag a record already carries, defaulting to visible when its type has none. A record the
 * mask left as a graph placeholder opts in by setting `isPrivate: true`; spreading this over a
 * type that lacks the field must not invent `false` where the caller spread a true flag first.
 */
export function privacyOf(record?: unknown): PrivacyFlag {
	return { isPrivate: (record as Partial<PrivacyFlag> | undefined)?.isPrivate === true };
}

/** What an owner or manager can set on a person (ADR-015); `auto` follows the derived living state. */
export const PERSON_PRIVACY_VALUES = ['auto', 'public', 'private'] as const;
export type PersonPrivacy = (typeof PERSON_PRIVACY_VALUES)[number];

/** Bounds on a tree's threshold: below this living people would be shown; above it nothing is ever old enough. */
export const MIN_MAX_ALIVE_YEARS = 50;
export const MAX_MAX_ALIVE_YEARS = 150;

/** Recent-death window in years; 0 shows the dead however recently they died. */
export const MAX_RECENT_DEATH_YEARS = 100;

export interface PrivacySettingsDto {
	maxAliveYears: number;
	/** A death this many years ago or less keeps the person hidden as if living; 0 turns it off. */
	recentDeathYears: number;
	shouldShowPrivateStructure: boolean;
}
