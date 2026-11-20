/**
 * Rows one request reads about a tree more than once: the caller's membership, the tree's privacy
 * settings, whether it is public, and which tree an address segment names. A page load runs the
 * layout and the page, each with several services, and every one of them asks the same questions
 * of the same rows (ADR-015).
 *
 * One instance lives for ONE request (`hooks.server.ts` makes it) and is never kept between
 * requests: a removed member, a changed role or a withdrawn grant must take effect on the very next
 * request, so nothing here may outlive the request or sit in module scope. A context without one
 * reads every time, as jobs and workflows do.
 *
 * Entries are promises, so callers running in parallel share one in-flight read rather than each
 * starting their own.
 */
export class RequestReads {
	private readonly byTree = new Map<string, Map<string, Promise<unknown>>>();
	private readonly bySegment = new Map<string, Promise<unknown>>();

	/** The caller's membership in a tree, or null for a non-member. */
	membership<T>(treeId: string, userId: string, read: () => Promise<T>): Promise<T> {
		return this.once(this.treeEntries(treeId), `member:${userId}`, read);
	}

	/** The tree's privacy settings (also carries its date format and public flag). */
	settings<T>(treeId: string, read: () => Promise<T>): Promise<T> {
		return this.once(this.treeEntries(treeId), 'settings', read);
	}

	/** Whether the tree is the install's public one. */
	isPublic<T>(treeId: string, read: () => Promise<T>): Promise<T> {
		return this.once(this.treeEntries(treeId), 'public', read);
	}

	/** The tree id an address segment (id or slug) resolves to. */
	segment<T>(segment: string, read: () => Promise<T>): Promise<T> {
		return this.once(this.bySegment, segment, read);
	}

	/**
	 * Drops everything read about a tree. Called by any service that changes a membership, the
	 * tree's settings or its publication, so the rest of the same request reads the new rows. The
	 * segments go too, since a rename can move a slug to another tree or away from this one.
	 */
	forgetTree(treeId: string): void {
		this.byTree.delete(treeId);
		this.bySegment.clear();
	}

	/** For a write that spans every tree the caller belongs to, such as leaving Epoch. */
	forgetAll(): void {
		this.byTree.clear();
		this.bySegment.clear();
	}

	private treeEntries(treeId: string): Map<string, Promise<unknown>> {
		let entries = this.byTree.get(treeId);
		if (!entries) {
			entries = new Map();
			this.byTree.set(treeId, entries);
		}
		return entries;
	}

	private once<T>(
		entries: Map<string, Promise<unknown>>,
		key: string,
		read: () => Promise<T>
	): Promise<T> {
		const held = entries.get(key);
		if (held) return held as Promise<T>;
		const pending = read();
		entries.set(key, pending);
		// A failed read must not be replayed to the next caller: evict it so a retry reads again. Only
		// if it is still ours, in case a forget and a fresh read have replaced it meanwhile.
		pending.catch(() => {
			if (entries.get(key) === pending) entries.delete(key);
		});
		return pending;
	}
}

/**
 * Forget a tree's memoised reads around a write that changes them. Runs in `finally` so a write
 * that failed half-way (a batch is atomic, but a service may throw after it) never leaves a
 * stale entry; absent `reads` is a no-op.
 */
export async function writingTree<T>(
	reads: RequestReads | undefined,
	treeId: string,
	write: () => Promise<T>
): Promise<T> {
	try {
		return await write();
	} finally {
		reads?.forgetTree(treeId);
	}
}
