import { describe, expect, it, vi } from 'vitest';
import { RequestReads, writingTree } from './request-reads';

describe('RequestReads', () => {
	it('shares one in-flight read between parallel callers', async () => {
		const reads = new RequestReads();
		const read = vi.fn(async () => ({ role: 'viewer' }));
		const [a, b, c] = await Promise.all([
			reads.membership('t1', 'u1', read),
			reads.membership('t1', 'u1', read),
			reads.membership('t1', 'u1', read)
		]);
		expect(read).toHaveBeenCalledTimes(1);
		expect(b).toBe(a);
		expect(c).toBe(a);
	});

	it('keeps a tree, a user and a kind of read apart', async () => {
		const reads = new RequestReads();
		const read = vi.fn(async () => null);
		await reads.membership('t1', 'u1', read);
		await reads.membership('t1', 'u2', read);
		await reads.membership('t2', 'u1', read);
		await reads.settings('t1', read);
		await reads.isPublic('t1', read);
		await reads.segment('t1', read);
		expect(read).toHaveBeenCalledTimes(6);
	});

	it('evicts a rejected read so the next caller reads again', async () => {
		const reads = new RequestReads();
		const read = vi
			.fn<() => Promise<string>>()
			.mockRejectedValueOnce(new Error('D1 hiccup'))
			.mockResolvedValue('ok');
		await expect(reads.settings('t1', read)).rejects.toThrow('D1 hiccup');
		await expect(reads.settings('t1', read)).resolves.toBe('ok');
		expect(read).toHaveBeenCalledTimes(2);
	});

	it('does not evict a newer read when an older one fails late', async () => {
		const reads = new RequestReads();
		let fail!: (error: Error) => void;
		const slow = reads.settings('t1', () => new Promise<string>((_, reject) => (fail = reject)));
		const settled = slow.catch(() => {});
		reads.forgetTree('t1');
		const fresh = vi.fn(async () => 'new');
		await reads.settings('t1', fresh);
		fail(new Error('late'));
		await settled;
		await reads.settings('t1', fresh);
		expect(fresh).toHaveBeenCalledTimes(1);
	});

	it('forgets one tree but not another, and every segment with it', async () => {
		const reads = new RequestReads();
		const read = vi.fn(async () => 1);
		await reads.settings('t1', read);
		await reads.settings('t2', read);
		await reads.segment('slug', read);
		reads.forgetTree('t1');
		await reads.settings('t1', read);
		await reads.settings('t2', read);
		await reads.segment('slug', read);
		expect(read).toHaveBeenCalledTimes(5);
	});

	it('forgets everything', async () => {
		const reads = new RequestReads();
		const read = vi.fn(async () => 1);
		await reads.settings('t1', read);
		await reads.membership('t2', 'u', read);
		reads.forgetAll();
		await reads.settings('t1', read);
		await reads.membership('t2', 'u', read);
		expect(read).toHaveBeenCalledTimes(4);
	});
});

describe('writingTree', () => {
	it('forgets the tree after the write, even when the write throws', async () => {
		const reads = new RequestReads();
		const read = vi.fn(async () => 1);
		await reads.settings('t1', read);
		await expect(
			writingTree(reads, 't1', async () => {
				throw new Error('conflict');
			})
		).rejects.toThrow('conflict');
		await reads.settings('t1', read);
		expect(read).toHaveBeenCalledTimes(2);
	});

	it('is a plain call when the context has no memo', async () => {
		await expect(writingTree(undefined, 't1', async () => 7)).resolves.toBe(7);
	});
});
