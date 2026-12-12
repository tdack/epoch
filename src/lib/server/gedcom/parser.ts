import { parseDateValue } from '../../shared/date-value';
import type { Sex } from '../../shared/sex';
import { NAME_TYPES, type NameType } from '../domain/genealogy-model';
import {
	FAMILY_ALIAS_REFN_TYPE,
	FAMC_CITATION_TAG,
	PARENT_PEDIGREE_TAG,
	PRIVACY_PUBLIC_TAG,
	RESTRICTING_RESN_WORDS,
	LEGACY_MARRIED_NAME_TAG,
	NAME_CHANGE_NOTE,
	SEX_X_TAG
} from './tags';
import { fromGedcom7Date } from './date-dialect';
import { canonicalNameValue } from './name-value';
import { buildGedcomTree, collectLines, type GedcomNode } from './node';
import { extractFactDetails, type FactDetails } from './fact-details';
import { LINE_BREAK, logicalText, normalizedNodeText } from './evidence-lines';
import {
	mergeCitations,
	parseCitation,
	parseRepositoryRecord,
	parseSourceRecord,
	type ParsedCitation,
	type ParsedRepository,
	type ParsedSource
} from './evidence-parse';

import {
	embeddedContentKey,
	linkTitleFor,
	normalisedFilePath,
	parseMediaBody,
	parseMediaPointer,
	parseMediaRecord,
	type ParsedMediaLink,
	type ParsedMediaObject
} from './media-parse';
import {
	isNoteNode,
	mergeNoteLinks,
	parseNoteLink,
	parseNoteRecord,
	splitNotes,
	type ParsedNoteLink,
	type ParsedSharedNote
} from './note-parse';

export type { ParsedCitation } from './evidence-parse';
export type { ParsedMediaLink } from './media-parse';
export { mergeCitations, mergeNoteLinks };

/** The dialects an import reads. 5.5 is read as 5.5.1, of which it is very nearly a subset. */
export type GedcomVersion = '5.5' | '5.5.1' | '7.0';

/**
 * A child's relationship to the parents of a family (`PEDI`). `sealing` and `other` have no
 * neutral parent-child type of their own; they are kept so export can write them back.
 */
type Pedigree = 'birth' | 'adopted' | 'foster' | 'sealing' | 'other';

/** A child's `FAMC` link with the pedigree it carries; `parentPedigrees` is Epoch's per-parent extension. */
interface ParsedFamcLink {
	familyId: string;
	pedigree?: Pedigree;
	/** Parent XREF to the pedigree that differs from `pedigree`, from `_PEDI_PARENT`. */
	parentPedigrees?: Record<string, Pedigree>;
	/** The `SOUR` citations under this `FAMC`. */
	citations: ParsedCitation[];
	/** The notes under this `FAMC`. */
	notes: ParsedNoteLink[];
	/** The `FAMC` and everything under it as the file wrote it, for a link the model cannot hold. */
	raw: string[];
}

/** The 7.0 pointer to a record that is not in this file. */
const VOID_POINTER = '@VOID@';

/** One `NAME` record of an individual, in file order. The first is the primary name. */
interface ParsedName {
	type: NameType;
	/** The word of a free-text 5.5.1 TYPE (or a 7.0 PHRASE) under `other`; `_MARNM` for the legacy tag. */
	gedcomType?: string;
	givenName?: string;
	surname?: string;
	prefix?: string;
	suffix?: string;
	nickname?: string;
	surnamePrefix?: string;
	/** From an Epoch name-change `NOTE` (ADR-013): when the name came into use. */
	dateText?: string;
	/** From the same note: the family it came from, as the file's XREF. */
	unionXref?: string;
	/** That note's own line, kept so a family the file does not have leaves the note in place. */
	changeNoteLine?: string;
	/** The `NAME` payload as the file wrote it, when the parts do not rebuild it exactly (name-value.ts). */
	rawValue?: string;
	/** What the parts build on import; the raw payload is written back only while they still do. */
	canonValue?: string;
	/** The `NAME` had no `TYPE` and is not the first, so it reads as `aka` without ever saying so. */
	isUntyped?: boolean;
	/** The name was on the `NAME` line alone: no `GIVN`, `SURN`, `NPFX`, `NSFX` or `SPFX` beneath it. */
	isLineOnly?: boolean;
	/** Sub-structures with no column (NOTE, SOUR, FONE, ROMN, custom tags), verbatim, written back inside this NAME. */
	extra: string[];
	/** The `SOUR` citations under this `NAME`, in file order. */
	citations: ParsedCitation[];
	/** The notes under this `NAME`, in file order; Epoch's own name-change note is not one. */
	notes: ParsedNoteLink[];
}

interface ParsedIndividual {
	id: string; // e.g. @I1@ or I1
	/** The primary (first) name's given name and surname, kept for callers that want one name. */
	givenName?: string;
	surname?: string;
	names?: ParsedName[];
	sex?: Sex;
	/** From `RESN privacy` or `confidential` (private) or `_EPOCH_PRIVACY public`; absent means derive it. */
	privacy?: 'private' | 'public';
	famc?: string[]; // Family where person is child
	famcLinks?: ParsedFamcLink[];
	fams?: string[]; // Family where person is spouse
	events: ParsedEvent[];
	/** The `SOUR` citations on the person themself, in file order. */
	citations: ParsedCitation[];
	/** The notes on the person themself, in file order. */
	notes: ParsedNoteLink[];
	/** Pointers to media records on the person themself, in file order. */
	mediaLinks?: ParsedMediaLink[];
}

export interface ParsedFamily {
	id: string; // e.g. @F1@ or F1
	/** The first `HUSB` and the first `WIFE`; `partners` is the whole list. */
	husbandId?: string;
	wifeId?: string;
	/** Every resolved `HUSB` and `WIFE`, in the order the file listed them, with the role it used. */
	partners: { personId: string; role: 'HUSB' | 'WIFE' }[];
	children: {
		childId: string;
		pedigree?: Pedigree;
		parentPedigrees?: Record<string, Pedigree>;
		/** The citations under the child's own `FAMC` for this family. */
		citations?: ParsedCitation[];
		/** The notes under the child's own `FAMC` for this family. */
		notes?: ParsedNoteLink[];
	}[];
	events: ParsedEvent[];
	/** The `SOUR` citations on the family record. */
	citations: ParsedCitation[];
	/** The notes on the family record. */
	notes: ParsedNoteLink[];
	/** Pointers to media records on the family record, in file order. */
	mediaLinks?: ParsedMediaLink[];
	/** XREFs of families merged into this one, from `REFN` records typed `epoch-merged-family`. */
	aliases?: string[];
}

export interface ParsedEvent extends FactDetails {
	id?: string;
	type: string;
	dateRaw?: string;
	dateSort?: string;
	dateSortEnd?: string | null;
	place?: string;
	/** Pre-fact-field text (CAUS, NOTE or line value in one). Rows imported before a family event's payload was its `value` still hold it here. */
	description?: string;
	/** Individual events only: the text on the event's own line (`1 OCCU Carpenter`). */
	value?: string;
	/** `2 CAUS` */
	cause?: string;
	/** `2 AGE` */
	age?: string;
	/** `2 NOTE`, read the way a tree imported before ADR-029 holds it: the first plain note's text. */
	notes?: string;
	/** The notes under the event, in file order, when notes are read into records. */
	noteLinks?: ParsedNoteLink[];
	/** Every other line under the event, verbatim and in order (`gedcomExtra`). */
	extra?: string[];
	/** The `SOUR` citations under the event, in file order. */
	citations?: ParsedCitation[];
	/** Pointers to media records under the event, in file order. */
	mediaLinks?: ParsedMediaLink[];
}

/** The submitter record a `HEAD.SUBM` names. */
interface ParsedSubmitter {
	name: string;
	email?: string;
	www?: string;
	/** The whole record as the file wrote it. */
	record: { xref: string | null; lines: string[] };
	/**
	 * Whether the setting holds all of it: the record has only a name, an email and a web address, and
	 * nothing else in the file points at it. If not, the import keeps the record as well, so its
	 * address, notes and the pointers to it are not lost.
	 */
	isPlain: boolean;
}

/**
 * The owner of the header structures kept verbatim (`LANG`, `PLAC`, `SCHMA`). It has no `@`, so no
 * record's XREF can be it.
 */
export const HEADER_OWNER = 'HEAD';

/** The `HEAD` children Epoch cannot rebuild and so keeps as they were. `LANG` and `SCHMA` are 7.0 only. */
const KEPT_HEADER_TAGS: ReadonlySet<string> = new Set(['LANG', 'PLAC', 'SCHMA']);

export interface ParsedGedcomData {
	version: GedcomVersion;
	individuals: ParsedIndividual[];
	families: ParsedFamily[];
	/** A tree name the file carries in a `HEAD` note beginning `Tree:`; absent when it carries none. */
	treeName?: string;
	/** The `HEAD.FILE` value, the name the file's program last saved it under. */
	fileTreeName?: string;
	/**
	 * Raw lines of structures the parser does not yet model, preserved verbatim
	 * so they survive export. `xref` is the owning record's XREF (or null for
	 * tree/header-level records).
	 */
	preserved: Array<{ xref: string | null; lines: string[] }>;
	/**
	 * The record `HEAD.SUBM` points at, read as the tree's submitter (ADR-075). It is not in
	 * `preserved`: the import decides whether it fills the tree's setting, and keeps it as a root
	 * record only when it does not, so it is never exported twice.
	 */
	submitter?: ParsedSubmitter;
	/** The XREF `HEAD.SUBM` points at, so an import that keeps that record can keep the pointer too. */
	headerSubmitterXref?: string;
	/** Root `SOUR` records (ADR-028). Empty when the file is read with `isEvidenceModelled` off. */
	sources: ParsedSource[];
	/** Root `REPO` records. */
	repositories: ParsedRepository[];
	/** Root `NOTE`/`SNOTE` records (ADR-029). Empty when the file is read with `isNotesModelled` off. */
	notes: ParsedSharedNote[];
	/**
	 * Media records (ADR-082): every `0 @x@ OBJE`, then each distinct embedded 5.5.1 `OBJE`. A
	 * pointer under a person, family, source or fact names one by `key`.
	 */
	media: ParsedMediaObject[];
	/**
	 * Pointers the file makes to a record it does not have, kept as retained lines instead of links.
	 * `void` is the 7.0 `@VOID@`, a legal pointer meaning "a record that is not in this file"; `absent`
	 * names an XREF no record of the file carries, which is a broken file but not a reason to fail.
	 */
	unresolved: { void: number; absent: number };
}

export interface ParseOptions {
	/**
	 * Read sources, repositories and citations into records. Off keeps them as retained lines, as
	 * a tree imported before ADR-028 holds them; only the backfill's tests need that.
	 */
	isEvidenceModelled?: boolean;
	/**
	 * Read shared notes and the notes under structures into records (ADR-029). Off keeps them as
	 * retained lines, and a fact's first plain note in its own text, as a tree imported before
	 * this change holds them; only the backfill's tests need that.
	 */
	isNotesModelled?: boolean;
	/**
	 * Read an event's address, classification, agency, contacts, coordinates and religion into their
	 * own fields (see fact-details.ts). Off keeps them as the lines they were, and drops a place's
	 * sub-lines as a tree imported before those fields existed holds them; only the backfill's tests
	 * need that.
	 */
	areFactDetailsModelled?: boolean;
}

/** Individual-level event tags shared by GEDCOM 5.5.1 and 7.0. */
const INDIVIDUAL_EVENT_TAGS = new Set([
	'BIRT',
	'CHR',
	'DEAT',
	'BURI',
	'CREM',
	'ADOP',
	'BAPM',
	'BARM',
	'BASM',
	'BLES',
	'CHRA',
	'CONF',
	'FCOM',
	'ORDN',
	'NATU',
	'EMIG',
	'IMMI',
	'CENS',
	'PROB',
	'WILL',
	'GRAD',
	'RETI',
	'EVEN',
	'DSCR',
	'EDUC',
	'IDNO',
	'NCHI',
	'NMR',
	'OCCU',
	'PROP',
	'RELI',
	'RESI',
	'SSN',
	'TITL',
	'NATI',
	'CAST',
	'_MILT',
	'FACT'
]);

/** Family-level event tags shared by GEDCOM 5.5.1 and 7.0. */
const FAMILY_EVENT_TAGS = new Set([
	'MARR',
	'DIV',
	'ANUL',
	'CENS',
	'ENGA',
	'MARB',
	'MARC',
	'MARL',
	'MARS',
	'DIVF',
	'_PSTART',
	'_SEPR',
	'EVEN'
]);

/**
 * Split a GEDCOM `NAME` value ("Given /Surname/ Suffix") into parts. A lazy-prefix regex here
 * once matched an empty prefix and left the slashes inside the given name whenever the record
 * had no GIVN/SURN children.
 */
export function parseGedcomNameValue(value: string): { givenName?: string; surname?: string } {
	const open = value.indexOf('/');
	const close = open === -1 ? -1 : value.indexOf('/', open + 1);
	if (open === -1 || close === -1) {
		// No complete surname delimiters; drop a stray slash rather than keep it in the name.
		return { givenName: value.replace(/\//g, ' ').replace(/\s+/g, ' ').trim() || undefined };
	}
	const before = value.slice(0, open);
	const after = value.slice(close + 1);
	const given = `${before} ${after}`.replace(/\s+/g, ' ').trim();
	return {
		givenName: given || undefined,
		surname: value.slice(open + 1, close).trim() || undefined
	};
}

/**
 * Detect the GEDCOM version from the `GEDC.VERS` value in the header.
 * Defaults to 5.5.1 when the version cannot be determined.
 */
export function detectGedcomVersion(rawContent: string): GedcomVersion {
	const lines = rawContent.split(LINE_BREAK);
	let isInGedc = false;
	for (const line of lines) {
		const trimmed = line.trim();
		if (/^1\s+GEDC$/.test(trimmed)) {
			isInGedc = true;
			continue;
		}
		if (isInGedc) {
			const vers = trimmed.match(/^2\s+VERS\s+(.+)$/);
			if (vers) {
				const version = vers[1].trim();
				if (version.startsWith('7')) return '7.0';
				return version === '5.5' ? '5.5' : '5.5.1';
			}
			if (/^\d+\s+\S/.test(trimmed)) break;
		}
	}
	return '5.5.1';
}

/** `PEDI` payloads are lowercase in 5.5.1 and uppercase in 7.0; anything else is `other`. */
function parsePedigree(value: string | undefined): Pedigree | undefined {
	const text = value?.trim().toLowerCase();
	if (!text) return undefined;
	return text === 'birth' || text === 'adopted' || text === 'foster' || text === 'sealing'
		? text
		: 'other';
}

/**
 * Standardize a GEDCOM date into sortable bounds without fabricating exact
 * days from partial dates. Delegates to the domain date parser so that
 * `1900` yields year-precision bounds and `ABT 1900` keeps its qualifier.
 */
export function normalizeGedcomDate(dateStr?: string): {
	raw?: string;
	sort?: string;
	sortEnd?: string | null;
} {
	if (!dateStr || !dateStr.trim()) return {};
	const value = parseDateValue(dateStr);
	return {
		raw: value.raw || undefined,
		sort: value.sortStart ?? undefined,
		sortEnd: value.sortEnd ?? null
	};
}

/**
 * The date text of a `DATE` node as Epoch stores it. A 7.0 date's `PHRASE` is folded into the
 * text the 5.5.1 way, so the phrase is not lost and a 7.0 export splits it out again.
 */
function dateTextOf(dateNode: GedcomNode | undefined, version: GedcomVersion): string | undefined {
	if (!dateNode || version !== '7.0') return dateNode?.value;
	return fromGedcom7Date(dateNode.value, dateNode.children.find((c) => c.tag === 'PHRASE')?.value);
}

/**
 * A node's sub-lines, verbatim with their levels, or nothing. Kept so a `TIME` under a `DATE`, a
 * `CONT` under a `CAUS` or a `PHRASE` under an `AGE` survives the round trip; the model has no
 * column for them. Spread into the event so an absent set leaves no key.
 */
function subLinesOf(
	key: 'dateExtra' | 'causeExtra' | 'ageExtra',
	node: GedcomNode | undefined,
	skipTag?: string
) {
	const lines = (node?.children ?? []).filter((c) => c.tag !== skipTag).flatMap(collectLines);
	return lines.length > 0 ? { [key]: lines } : {};
}

/**
 * Normalise the parsed values in place: drop the code points GEDCOM forbids in text, and put back a
 * leading `@` the file escaped as `@@` (7.0's way of saying "text, not a pointer"). Applies to both
 * dialects, because a 5.5.1 file can carry the same `@@` text even though the standard never named
 * it. Kept lines are not touched: they are written back exactly as the file had them.
 */
export function normalizeModelText(nodes: GedcomNode[]): void {
	for (const node of nodes) {
		if (node.value !== undefined) node.value = normalizedNodeText(node);
		normalizeModelText(node.children);
	}
}

/**
 * The tree name a `HEAD` carries: the first header note whose first line is `Tree: <name>`. Only a
 * `HEAD` note counts — a record `NOTE` belongs to a person or family, never to the tree. The name
 * is the first line only, trimmed and capped, so a stray continuation cannot leak into it.
 */
function headTreeName(head: GedcomNode): string | undefined {
	for (const child of head.children) {
		if (!isNoteNode(child)) continue;
		const firstLine = (logicalText(child).split(LINE_BREAK)[0] ?? '').trim();
		const match = firstLine.match(/^Tree:\s?(.*)$/);
		const name = match?.[1].trim().slice(0, 200);
		if (name) return name;
	}
	return undefined;
}

const NAME_TYPE_BY_WORD: Record<string, NameType> = Object.fromEntries(
	Object.values(NAME_TYPES).map((t) => [t, t])
);

/** `TYPE` is lowercase in 5.5.1 and uppercase in 7.0; a word that is neither of the known ones is free text. */
function parseNameType(
	value: string | undefined,
	phrase?: string
): { type: NameType; gedcomType?: string } {
	const word = value?.trim();
	if (!word) return { type: NAME_TYPES.OTHER };
	const known = NAME_TYPE_BY_WORD[word.toLowerCase()];
	if (known === NAME_TYPES.OTHER)
		return { type: known, ...(phrase?.trim() ? { gedcomType: phrase.trim() } : {}) };
	if (known) return { type: known };
	return { type: NAME_TYPES.OTHER, gedcomType: word };
}

const MODELLED_NAME_TAGS = new Set(['TYPE', 'NPFX', 'GIVN', 'NICK', 'SPFX', 'SURN', 'NSFX']);

const NAME_PART_TAGS: ReadonlySet<string> = new Set(['GIVN', 'SURN', 'NPFX', 'NSFX', 'SPFX']);

/**
 * Read one `NAME` record. The line's value supplies what the sub-tags do not; the sub-tags win.
 * A suffix on the line is kept in the given name when there is no `NSFX`, as it always was. An
 * untyped name is birth when it is the first and `aka` after that: GEDCOM says nothing, and a
 * second name is not the one the person was born with.
 */
function parseNameNode(
	node: GedcomNode,
	collect: (n: GedcomNode) => string[],
	isPrimary: boolean,
	isEvidenceModelled: boolean,
	isNotesModelled: boolean
): ParsedName {
	const sub = (tag: string) => node.children.find((c) => c.tag === tag)?.value?.trim() || undefined;
	const value = node.value ?? '';
	const open = value.indexOf('/');
	const close = open === -1 ? -1 : value.indexOf('/', open + 1);
	let { givenName, surname } = parseGedcomNameValue(value);
	if (sub('NSFX') && close !== -1) {
		givenName = value.slice(0, open).replace(/\s+/g, ' ').trim() || undefined;
	}
	const prefix = sub('NPFX');
	if (prefix && givenName?.startsWith(`${prefix} `))
		givenName = givenName.slice(prefix.length + 1).trim() || undefined;
	const typeNode = node.children.find((c) => c.tag === 'TYPE');
	const surn = sub('SURN');
	const spfx = sub('SPFX');
	// The line writes the surname prefix inside the slashes ("/de la Cruz/"); the column holds it apart.
	if (spfx && !surn && surname?.startsWith(`${spfx} `))
		surname = surname.slice(spfx.length + 1).trim() || undefined;
	const changeNode = node.children.find(
		(c) =>
			c.tag === 'NOTE' &&
			c.children.length === 0 &&
			c.value &&
			NAME_CHANGE_NOTE.test(c.value.trim())
	);
	const change = changeNode ? NAME_CHANGE_NOTE.exec(changeNode.value!.trim()) : null;
	// Epoch's own name-change note (ADR-013) is never a user's note; any other note is.
	const { notes, others } = splitNotes(node.children, isNotesModelled, (c) => c === changeNode);
	const parts = {
		givenName: sub('GIVN') ?? givenName,
		surname: surn ?? surname,
		prefix,
		suffix: sub('NSFX') ?? undefined,
		surnamePrefix: spfx
	};
	const canonValue = canonicalNameValue(parts);
	return {
		...(typeNode
			? parseNameType(typeNode.value, typeNode.children.find((c) => c.tag === 'PHRASE')?.value)
			: { type: isPrimary ? NAME_TYPES.BIRTH : NAME_TYPES.AKA }),
		...parts,
		nickname: sub('NICK'),
		...(value && value !== canonValue ? { rawValue: value, canonValue } : {}),
		...(!typeNode && !isPrimary ? { isUntyped: true } : {}),
		...(!node.children.some((c) => NAME_PART_TAGS.has(c.tag)) ? { isLineOnly: true } : {}),
		...(change?.[1] ? { dateText: change[1] } : {}),
		...(change?.[2] ? { unionXref: change[2] } : {}),
		...(changeNode ? { changeNoteLine: changeNode.rawLine } : {}),
		extra: others
			.filter(
				(c) =>
					!MODELLED_NAME_TAGS.has(c.tag) &&
					c !== changeNode &&
					!(isEvidenceModelled && c.tag === 'SOUR')
			)
			.flatMap(collect),
		citations: isEvidenceModelled
			? node.children.filter((c) => c.tag === 'SOUR').map((c) => parseCitation(c, isNotesModelled))
			: [],
		notes
	};
}

/** A `_MARNM` value is "Given /Surname/" in some programs and just the surname in others. */
function parseLegacyMarriedName(value: string, primary: ParsedName | undefined): ParsedName {
	const hasSlashes = value.includes('/');
	const parts = hasSlashes
		? parseGedcomNameValue(value)
		: { givenName: primary?.givenName, surname: value.trim() || undefined };
	return {
		type: NAME_TYPES.MARRIED,
		gedcomType: LEGACY_MARRIED_NAME_TAG,
		...parts,
		extra: [],
		citations: [],
		notes: []
	};
}

/**
 * Parses raw GEDCOM string into hierarchical records
 */
export function parseGedcom(rawContent: string, options: ParseOptions = {}): ParsedGedcomData {
	const isEvidenceModelled = options.isEvidenceModelled ?? true;
	const isNotesModelled = options.isNotesModelled ?? true;
	const areFactDetailsModelled = options.areFactDetailsModelled ?? true;
	const version = detectGedcomVersion(rawContent);
	const rootNodes = buildGedcomTree(rawContent.split(LINE_BREAK));
	normalizeModelText(rootNodes);

	const individuals: ParsedIndividual[] = [];
	const families: ParsedFamily[] = [];
	const sources: ParsedSource[] = [];
	const repositories: ParsedRepository[] = [];
	const sharedNotes: ParsedSharedNote[] = [];
	const preserved: ParsedGedcomData['preserved'] = [];
	let treeName: string | undefined;
	let fileTreeName: string | undefined;
	let submitter: ParsedSubmitter | undefined;
	const headSubmitterXref = rootNodes
		.find((n) => n.tag === 'HEAD')
		?.children.find((c) => c.tag === 'SUBM')
		?.value?.trim();

	// A link in the model needs both ends to be rows, so a pointer is only followed when the file has the
	// record. Anything else (`@VOID@`, a record that was never there) is kept as the line it was.
	const personXrefs = new Set(
		rootNodes.filter((n) => n.tag === 'INDI' && n.xref).map((n) => n.xref)
	);
	const familyXrefs = new Set(
		rootNodes.filter((n) => n.tag === 'FAM' && n.xref).map((n) => n.xref)
	);
	/** The retained lines of a `FAMC` link's extras, so a link the model cannot hold can swap in the whole block. */
	const keptFamcExtras = new Map<ParsedFamcLink, { xref: string | null; lines: string[] }>();
	const unresolved = { void: 0, absent: 0 };
	/** Whether `pointer` names a record in `known`; if not, counts it for the report. */
	const isResolved = (pointer: string, known: Set<string | undefined>) => {
		if (known.has(pointer)) return true;
		unresolved[pointer === VOID_POINTER ? 'void' : 'absent']++;
		return false;
	};

	// Media records are read first, so a pointer can tell a record of the file from a missing one.
	const media: ParsedMediaObject[] = [];
	const mediaRecords = new Map<string, ParsedMediaObject>();
	const mediaRecordNodes = new Set<GedcomNode>();
	for (const node of rootNodes) {
		if (node.tag !== 'OBJE' || !node.xref || mediaRecords.has(node.xref)) continue;
		const record = parseMediaRecord(node);
		mediaRecords.set(node.xref, record);
		mediaRecordNodes.add(node);
		media.push(record);
	}
	/** Embedded copies by their first path, with what else they say, so a repeat joins the first. */
	const embeddedByPath = new Map<string, { object: ParsedMediaObject; content: string }>();
	/** Which object each host and fact has a pointer to already; a second one stays a kept line. */
	const pointedAt = new Set<string>();
	/**
	 * The link a pointer or an embedded `OBJE` under `scope` (a host, or a fact of it) becomes, or
	 * null when it stays a retained line: it names a record the file lacks, or `@VOID@`, or this
	 * scope has a link to that object already (ADR-082).
	 */
	const mediaLinkOf = (node: GedcomNode, scope: string): ParsedMediaLink | null => {
		if (node.tag !== 'OBJE') return null;
		const pointer = node.rawValue?.trim();
		let link: ParsedMediaLink;
		if (pointer) {
			const record = mediaRecords.get(pointer);
			if (node.isAtEscaped || !record || pointedAt.has(`${scope}|${record.key}`)) return null;
			link = parseMediaPointer(node, record.key);
		} else {
			if (node.children.length === 0) return null;
			const body = parseMediaBody(node);
			const first = body.files[0];
			const content = embeddedContentKey(body);
			const known = first ? embeddedByPath.get(normalisedFilePath(first.path)) : undefined;
			let object: ParsedMediaObject;
			if (known && known.content === content) {
				object = known.object;
			} else {
				object = { key: `embedded:${media.length}`, ...body };
				media.push(object);
				if (first) embeddedByPath.set(normalisedFilePath(first.path), { object, content });
			}
			if (pointedAt.has(`${scope}|${object.key}`)) return null;
			const title = linkTitleFor(first?.title, object);
			link = { objectKey: object.key, ...(title !== undefined ? { title } : {}), extra: [] };
		}
		pointedAt.add(`${scope}|${link.objectKey}`);
		return link;
	};
	/** The nodes left after the media pointers among them are taken into `into`. */
	const takeMediaLinks = (nodes: GedcomNode[], scope: string, into: ParsedMediaLink[]) =>
		nodes.filter((n) => {
			const link = mediaLinkOf(n, scope);
			if (link) into.push(link);
			return !link;
		});

	/** The citations among these nodes, or none when the file is read the retained way. */
	const citationsOf = (nodes: GedcomNode[]) =>
		isEvidenceModelled
			? nodes.filter((n) => n.tag === 'SOUR').map((n) => parseCitation(n, isNotesModelled))
			: [];
	const isCitation = (n: GedcomNode) => isEvidenceModelled && n.tag === 'SOUR';

	for (const node of rootNodes) {
		if (node.tag === 'HEAD') {
			const fileNode = node.children.find((c) => c.tag === 'FILE');
			if (fileNode?.value) fileTreeName = fileNode.value.trim();
			treeName = headTreeName(node);
			for (const child of node.children) {
				if (!KEPT_HEADER_TAGS.has(child.tag)) continue;
				if (version !== '7.0' && (child.tag === 'LANG' || child.tag === 'SCHMA')) continue;
				preserved.push({ xref: HEADER_OWNER, lines: collectLines(child) });
			}
		} else if (node.tag === 'INDI') {
			const id = node.xref || crypto.randomUUID();
			const names: ParsedName[] = [];
			const legacyMarried: string[] = [];
			// Absent until a SEX line is read: a person the file gave none stays without one on export.
			let sex: Sex | undefined;
			let isSexXFallback = false;
			let privacy: 'private' | 'public' | undefined;
			const famc: string[] = [];
			const famcLinks: ParsedFamcLink[] = [];
			const fams: string[] = [];
			const events: ParsedEvent[] = [];
			const citations: ParsedCitation[] = [];
			const notes: ParsedNoteLink[] = [];
			const personMedia: ParsedMediaLink[] = [];

			for (const child of node.children) {
				if (child.tag === 'NAME') {
					names.push(
						parseNameNode(
							child,
							collectLines,
							names.length === 0,
							isEvidenceModelled,
							isNotesModelled
						)
					);
				} else if (child.tag === LEGACY_MARRIED_NAME_TAG && child.value?.trim()) {
					legacyMarried.push(child.value);
				} else if (child.tag === 'SEX') {
					const val = child.value?.toUpperCase().trim();
					if (val === 'M' || val === 'F' || val === 'X') sex = val;
					else sex = 'U';
				} else if (child.tag === SEX_X_TAG && child.value?.trim().toUpperCase() === 'X') {
					isSexXFallback = true;
				} else if (
					child.tag === 'RESN' &&
					child.value?.split(',').some((w) => RESTRICTING_RESN_WORDS.has(w.trim().toLowerCase()))
				) {
					// The restriction becomes the override, so there is one source of truth. The whole list is
					// kept (`CONFIDENTIAL, LOCKED`): export writes it back as one line, and uses its
					// restricting word only while the person is still private.
					privacy = 'private';
					// A bare `privacy` is exactly what the override writes, so it needs no line of its own.
					if (child.value.trim().toUpperCase() !== 'PRIVACY')
						preserved.push({ xref: id, lines: [`${child.level} RESN ${child.value.trim()}`] });
				} else if (
					child.tag === PRIVACY_PUBLIC_TAG &&
					child.value?.trim().toLowerCase() === 'public'
				) {
					privacy = 'public';
				} else if (
					(child.tag === 'FAMC' || child.tag === 'FAMS') &&
					child.value &&
					!isResolved(child.value.trim(), familyXrefs)
				) {
					// Family links are rebuilt from the families on export, so a link to no family of the
					// file would vanish with its PEDI, STAT, NOTE and the rest. It stays as the line it was.
					preserved.push({ xref: id, lines: collectLines(child) });
				} else if (child.tag === 'FAMC' && child.value) {
					const familyId = child.value.trim();
					famc.push(familyId);
					const parentPedigrees: Record<string, Pedigree> = {};
					// A 7.0 export writes a citation here as `_SOUR`, which 7.0 has no `SOUR` for.
					const famcSubs = child.children.map((sub) =>
						sub.tag === FAMC_CITATION_TAG ? { ...sub, tag: 'SOUR' } : sub
					);
					for (const sub of famcSubs) {
						const parentPedigree =
							sub.tag === PARENT_PEDIGREE_TAG && sub.value
								? parsePedigree(sub.children.find((c) => c.tag === 'PEDI')?.value)
								: undefined;
						if (parentPedigree) parentPedigrees[sub.value!.trim()] = parentPedigree;
					}
					// STAT, NOTE and the like under FAMC have no model. Keep them, headed by their FAMC line,
					// so export writes them back under the same link (ADR-009).
					const { notes: linkNotes, others: linkOthers } = splitNotes(famcSubs, isNotesModelled);
					const extras = linkOthers.filter(
						(sub) => sub.tag !== 'PEDI' && sub.tag !== PARENT_PEDIGREE_TAG && !isCitation(sub)
					);
					const kept =
						extras.length > 0
							? { xref: id, lines: [child.rawLine, ...extras.flatMap(collectLines)] }
							: null;
					if (kept) preserved.push(kept);
					const link: ParsedFamcLink = {
						familyId,
						pedigree: parsePedigree(child.children.find((c) => c.tag === 'PEDI')?.value),
						...(Object.keys(parentPedigrees).length > 0 ? { parentPedigrees } : {}),
						citations: citationsOf(famcSubs),
						notes: linkNotes,
						raw: collectLines(child)
					};
					famcLinks.push(link);
					if (kept) keptFamcExtras.set(link, kept);
				} else if (child.tag === 'FAMS' && child.value) {
					fams.push(child.value.trim());
				} else if (INDIVIDUAL_EVENT_TAGS.has(child.tag)) {
					const factMedia: ParsedMediaLink[] = [];
					child.children = takeMediaLinks(child.children, `${id}#${events.length}`, factMedia);
					const dateNode = child.children.find((c) => c.tag === 'DATE');
					const placNode = child.children.find((c) => c.tag === 'PLAC');
					const textOf = (tag: string) =>
						child.children.find((c) => c.tag === tag)?.value?.trim() || undefined;
					const { raw, sort, sortEnd } = normalizeGedcomDate(dateTextOf(dateNode, version));

					// The first plain NOTE is the fact's note. A note with continuation lines, a second note,
					// a citation, an OBJE or a custom tag has no column and is kept verbatim (ADR-023).
					// With notes read into records every note under the fact is one, in file order, and the
					// column's payload is not used; the old reading is kept for the backfill's tests, which
					// read the column back through this same parser.
					const noteNode = isNotesModelled
						? undefined
						: child.children.find((c) => c.tag === 'NOTE' && c.children.length === 0);
					const { notes: noteLinks, others: factOthers } = splitNotes(
						child.children,
						isNotesModelled
					);
					const details = areFactDetailsModelled ? extractFactDetails(child.children) : undefined;
					const modelled = new Set([
						dateNode,
						// The place is taken whole when its sub-lines are read with it; without that its sub-lines are dropped, as before.
						...(details ? details.consumed : [placNode]),
						child.children.find((c) => c.tag === 'CAUS'),
						child.children.find((c) => c.tag === 'AGE'),
						noteNode
					]);
					const extra = factOthers
						.filter((c) => !modelled.has(c) && !isCitation(c))
						.flatMap(collectLines);

					// Each piece keeps its own column, so a cause is not written back as a note and a
					// repeated fact stays a fact. `description` is left for family events and old rows.
					events.push({
						type: child.tag,
						dateRaw: raw,
						dateSort: sort,
						dateSortEnd: sortEnd,
						place: placNode?.value?.trim(),
						value: child.value?.trim() || undefined,
						cause: textOf('CAUS'),
						age: textOf('AGE'),
						// A 7.0 DATE's PHRASE is already folded into the date text, so it is not kept twice.
						...(areFactDetailsModelled
							? {
									...subLinesOf('dateExtra', dateNode, version === '7.0' ? 'PHRASE' : undefined),
									...subLinesOf(
										'causeExtra',
										child.children.find((c) => c.tag === 'CAUS')
									),
									...subLinesOf(
										'ageExtra',
										child.children.find((c) => c.tag === 'AGE')
									)
								}
							: {}),
						// The first note as the file wrote its payload, escape and all, so the backfill can
						// rebuild the line and classify it again exactly as a fresh read does. The model text
						// is not enough: `@@N1@` (text) and `@N1@` (a pointer) both normalise to `@N1@`.
						notes: noteNode?.rawValue?.trim() || undefined,
						...(isNotesModelled ? { noteLinks } : {}),
						...(extra.length > 0 ? { extra } : {}),
						...(details ? details.details : {}),
						citations: citationsOf(child.children),
						...(factMedia.length > 0 ? { mediaLinks: factMedia } : {})
					});
				} else if (isCitation(child)) {
					citations.push(parseCitation(child, isNotesModelled));
				} else if (isNotesModelled && isNoteNode(child) && parseNoteLink(child)) {
					notes.push(parseNoteLink(child)!);
				} else if (takeMediaLinks([child], id, personMedia).length === 0) {
					// A pointer to a media record of the file is a link, not a kept line.
				} else {
					// Preserve unmodeled individual-level structures (CHAN, NOTE, OBJE, REFN, ASSO, custom
					// tags, etc.) verbatim. A citation is one only while evidence is read the retained way.
					preserved.push({ xref: id, lines: collectLines(child) });
				}
			}

			// A legacy `_MARNM` follows the file's real names, so the first `NAME` stays the primary one.
			for (const value of legacyMarried) names.push(parseLegacyMarriedName(value, names[0]));
			individuals.push({
				id,
				givenName: names[0]?.givenName,
				surname: names[0]?.surname,
				names,
				// A 5.5.1 export cannot say X, so it writes U and `_EPOCH_SEX X`; put the X back.
				sex: (sex === 'U' || sex === undefined) && isSexXFallback ? 'X' : sex,
				...(privacy ? { privacy } : {}),
				famc,
				famcLinks,
				fams,
				events,
				citations,
				notes,
				...(personMedia.length > 0 ? { mediaLinks: personMedia } : {})
			});
		} else if (node.tag === 'FAM') {
			const id = node.xref || crypto.randomUUID();
			let husbandId: string | undefined;
			let wifeId: string | undefined;
			const partners: ParsedFamily['partners'] = [];
			const children: ParsedFamily['children'] = [];
			const aliases: string[] = [];
			const events: ParsedEvent[] = [];
			const citations: ParsedCitation[] = [];
			const notes: ParsedNoteLink[] = [];
			const familyMedia: ParsedMediaLink[] = [];
			// What hangs under a partner or child link (`PHRASE`, a custom tag) has no column. It is kept
			// headed by its own line, as a `FAMC`'s is, and written back inside the same link.
			const linkLines: { key: string; lines: string[] }[] = [];
			const keepLinkLines = (link: GedcomNode) => {
				const subs = link.children.filter((c) => !(link.tag === 'CHIL' && c.tag === 'PEDI'));
				if (subs.length > 0)
					linkLines.push({
						key: `${link.tag} ${link.value!.trim()}`,
						lines: [link.rawLine, ...subs.flatMap(collectLines)]
					});
			};

			for (const child of node.children) {
				if (
					(child.tag === 'HUSB' || child.tag === 'WIFE' || child.tag === 'CHIL') &&
					child.value &&
					!isResolved(child.value.trim(), personXrefs)
				) {
					// A partner or child who is not a person of this file cannot be a row; the line, with its
					// PHRASE or any other sub-line, is written back as it came.
					preserved.push({ xref: id, lines: collectLines(child) });
				} else if (child.tag === 'HUSB' && child.value) {
					// A same-sex family may carry two `HUSB`; the first stays the one `husbandId` names.
					husbandId ??= child.value.trim();
					partners.push({ personId: child.value.trim(), role: 'HUSB' });
					keepLinkLines(child);
				} else if (child.tag === 'WIFE' && child.value) {
					wifeId ??= child.value.trim();
					partners.push({ personId: child.value.trim(), role: 'WIFE' });
					keepLinkLines(child);
				} else if (child.tag === 'CHIL' && child.value) {
					keepLinkLines(child);
					// `PEDI` under `CHIL` is not standard; files Epoch used to export carry it there, so it is
					// still read, but the child's own `FAMC` takes precedence below.
					const pedigree =
						parsePedigree(child.children.find((c) => c.tag === 'PEDI')?.value) ?? 'birth';
					children.push({ childId: child.value.trim(), pedigree });
				} else if (
					child.tag === 'REFN' &&
					child.value &&
					child.children.some((c) => c.tag === 'TYPE' && c.value?.trim() === FAMILY_ALIAS_REFN_TYPE)
				) {
					const alias = child.value.trim();
					aliases.push(alias.startsWith('@') ? alias : `@${alias}@`);
				} else if (FAMILY_EVENT_TAGS.has(child.tag)) {
					const factMedia: ParsedMediaLink[] = [];
					child.children = takeMediaLinks(child.children, `${id}#${events.length}`, factMedia);
					const dateNode = child.children.find((c) => c.tag === 'DATE');
					const placNode = child.children.find((c) => c.tag === 'PLAC');
					const { raw, sort, sortEnd } = normalizeGedcomDate(dateTextOf(dateNode, version));

					const { notes: noteLinks, others: factOthers } = splitNotes(
						child.children,
						isNotesModelled
					);
					const details = areFactDetailsModelled ? extractFactDetails(child.children) : undefined;
					const modelled = new Set([dateNode, ...(details ? details.consumed : [placNode])]);
					const extra = factOthers
						.filter((c) => !modelled.has(c) && !isCitation(c))
						.flatMap(collectLines);
					events.push({
						type: child.tag,
						dateRaw: raw,
						dateSort: sort,
						dateSortEnd: sortEnd,
						place: placNode?.value?.trim(),
						// The payload (`Y`, or text in 5.5.1) is the fact's own value, written back as the payload
						// and not as a note.
						value: child.value?.trim() || undefined,
						...(areFactDetailsModelled
							? subLinesOf('dateExtra', dateNode, version === '7.0' ? 'PHRASE' : undefined)
							: {}),
						...(isNotesModelled ? { noteLinks } : {}),
						...(extra.length > 0 ? { extra } : {}),
						...(details ? details.details : {}),
						citations: citationsOf(child.children),
						...(factMedia.length > 0 ? { mediaLinks: factMedia } : {})
					});
				} else if (isCitation(child)) {
					citations.push(parseCitation(child, isNotesModelled));
				} else if (isNotesModelled && isNoteNode(child) && parseNoteLink(child)) {
					notes.push(parseNoteLink(child)!);
				} else if (takeMediaLinks([child], id, familyMedia).length === 0) {
					// A pointer to a media record of the file is a link, not a kept line.
				} else {
					// Preserve unmodeled family-level structures verbatim.
					preserved.push({ xref: id, lines: collectLines(child) });
				}
			}

			// A child is held by a link to a parent, so a family with no partner has nowhere to keep one.
			// The CHIL lines stay as written rather than the children vanishing from the family.
			if (partners.length === 0 && children.length > 0) {
				// Indexed once: a partnerless family with many CHIL lines would otherwise scan every
				// kept line per child.
				const keptLineOf = new Map<string, { key: string; lines: string[] }>();
				for (const l of linkLines) if (!keptLineOf.has(l.key)) keptLineOf.set(l.key, l);
				for (const child of children.splice(0)) {
					const kept = keptLineOf.get(`CHIL ${child.childId}`);
					preserved.push({ xref: id, lines: kept?.lines ?? [`1 CHIL ${child.childId}`] });
				}
			} else {
				for (const link of linkLines) preserved.push({ xref: id, lines: link.lines });
			}

			families.push({
				id,
				husbandId,
				wifeId,
				partners,
				children,
				events,
				citations,
				notes,
				...(familyMedia.length > 0 ? { mediaLinks: familyMedia } : {}),
				...(aliases.length > 0 ? { aliases } : {})
			});
		} else if (isEvidenceModelled && node.tag === 'SOUR' && node.xref) {
			const sourceMedia: ParsedMediaLink[] = [];
			const kept = takeMediaLinks(node.children, node.xref, sourceMedia);
			sources.push({
				...parseSourceRecord({ ...node, children: kept }, isNotesModelled),
				...(sourceMedia.length > 0 ? { mediaLinks: sourceMedia } : {})
			});
		} else if (isEvidenceModelled && node.tag === 'REPO' && node.xref) {
			repositories.push(parseRepositoryRecord(node, isNotesModelled));
		} else if (isNotesModelled && isNoteNode(node) && node.xref) {
			sharedNotes.push(parseNoteRecord(node));
		} else if (
			node.tag === 'SUBM' &&
			node.xref &&
			node.xref === headSubmitterXref &&
			!submitter &&
			node.children.find((c) => c.tag === 'NAME')?.value?.trim()
		) {
			const text = (tag: string) => node.children.find((c) => c.tag === tag)?.value?.trim();
			submitter = {
				name: text('NAME')!,
				...(text('EMAIL') ? { email: text('EMAIL') } : {}),
				...(text('WWW') ? { www: text('WWW') } : {}),
				record: { xref: node.xref, lines: collectLines(node) },
				isPlain:
					node.children.every(
						(c) => ['NAME', 'EMAIL', 'WWW'].includes(c.tag) && c.children.length === 0
					) && rawContent.split(node.xref).length - 1 === 2
			};
		} else if (node.tag !== 'TRLR' && !mediaRecordNodes.has(node)) {
			// Preserve unrecognized root-level records (NOTE, SUBM, OBJE, custom records) so they are
			// retained for export. A root SOUR or REPO without an XREF cannot be pointed at, so it stays too.
			preserved.push({ xref: node.xref ?? null, lines: collectLines(node) });
		}
	}

	// The child's own `FAMC` is where PEDI belongs, so it decides the pedigree of that child's link.
	const linkOf = new Map<string, ParsedFamcLink>();
	for (const ind of individuals)
		for (const link of ind.famcLinks ?? []) linkOf.set(`${ind.id}|${link.familyId}`, link);
	for (const fam of families) {
		for (const child of fam.children) {
			const link = linkOf.get(`${child.childId}|${fam.id}`);
			if (link?.pedigree) child.pedigree = link.pedigree;
			if (link?.parentPedigrees) child.parentPedigrees = link.parentPedigrees;
			if (link && link.citations.length > 0) child.citations = link.citations;
			if (link && link.notes.length > 0) child.notes = link.notes;
		}
	}
	// A link is held by a family that has a partner and lists the child. Any other `FAMC` (to a family
	// with no partner, whose children stay as `CHIL` lines, or to one that does not list the child)
	// has nowhere to keep its pedigree, citations and notes, so the whole block stays as the file
	// wrote it, under the person (ADR-009). Its extras, retained as it was read, are the same lines.
	const holdsChildren = new Map(
		families
			.filter((f) => f.partners.length > 0)
			.map((f) => [f.id, new Set(f.children.map((c) => c.childId))] as const)
	);
	for (const ind of individuals) {
		for (const link of ind.famcLinks ?? []) {
			if (holdsChildren.get(link.familyId)?.has(ind.id)) continue;
			const entry = keptFamcExtras.get(link);
			if (entry) entry.lines = link.raw;
			else preserved.push({ xref: ind.id, lines: link.raw });
		}
	}

	return {
		version,
		individuals,
		families,
		treeName,
		fileTreeName,
		preserved,
		...(submitter ? { submitter } : {}),
		...(headSubmitterXref ? { headerSubmitterXref: headSubmitterXref } : {}),
		sources,
		repositories,
		notes: sharedNotes,
		media,
		unresolved
	};
}
