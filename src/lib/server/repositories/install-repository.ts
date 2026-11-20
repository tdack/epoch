import type { DbClient } from '../db';
import { installMeta } from '../db/schema';

export class InstallRepository {
	constructor(private db: DbClient) {}

	/**
	 * The install owner's address, lower-cased, or null before setup has written the row. Should
	 * more than one row exist, the oldest wins, so a stray second insert cannot take over the install.
	 */
	async findOwnerEmail(): Promise<string | null> {
		const [row] = await this.ownerEmailQuery();
		return row ? row.ownerEmail.trim().toLowerCase() : null;
	}

	/** The unexecuted owner read, for a caller that sends it in a batch with others. */
	ownerEmailQuery() {
		return this.db
			.select({ ownerEmail: installMeta.ownerEmail })
			.from(installMeta)
			.orderBy(installMeta.createdAt)
			.limit(1);
	}
}
