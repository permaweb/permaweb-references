import { describe, it, expect, vi } from 'vitest';
import {
	buildAuthorityInitsQuery,
	buildSetQuery,
	buildTxQuery,
	tagsToMessage,
	nodeToCandidate,
	discoverReferencesByAuthority,
	discoverSets,
	PHASE2_BOOTSTRAP_OWNER,
} from '../src/discovery';
import type { GqlNode } from '../src/discovery';

const node = (id: string, owner: string, tags: Record<string, string>, block?: number): GqlNode => ({
	id,
	owner: { address: owner },
	tags: Object.entries(tags).map(([name, value]) => ({ name, value })),
	block: block !== undefined ? { height: block } : null,
});

describe('buildSetQuery / §8', () => {
	it('filters by reference-id, scopes to the authority, and sorts ascending', () => {
		const q = buildSetQuery({ referenceId: 'R', authority: 'AUTH', minBlock: 7 });
		expect(q).not.toContain('"device"');
		expect(q).not.toContain('reference@1.0');
		expect(q).toContain('"reference-id"');
		expect(q).toContain('"R"');
		expect(q).toContain('owners: ["AUTH"]');
		expect(q).toContain('block: { min: 7 }');
		expect(q).toContain('sort: HEIGHT_ASC');
	});

	it('omits the owners filter when no authority is given', () => {
		expect(buildSetQuery({ referenceId: 'R' })).not.toContain('owners:');
	});

	it('escapes interpolated ids (no GraphQL injection)', () => {
		const q = buildSetQuery({ referenceId: 'a" b', authority: 'x"y' });
		expect(q).toContain('["a\\" b"]');
		expect(q).toContain('["x\\"y"]');
	});
});

describe('buildAuthorityInitsQuery', () => {
	it('finds bootstrap inits by explicit authority tag without relying on device lookup', () => {
		const q = buildAuthorityInitsQuery({ authority: 'AUTH' });
		expect(q).not.toContain('"device"');
		expect(q).not.toContain('reference@1.0');
		expect(q).toContain('"authority"');
		expect(q).toContain('"AUTH"');
	});
});

describe('buildTxQuery', () => {
	it('queries a single transaction by id', () => {
		expect(buildTxQuery('R')).toContain('transaction(id: "R")');
	});
});

describe('tagsToMessage / nodeToCandidate', () => {
	it('reconstructs a message from tags', () => {
		expect(tagsToMessage([{ name: 'device', value: 'reference@1.0' }, { name: 'timestamp', value: '5' }])).toEqual({
			device: 'reference@1.0',
			timestamp: '5',
		});
	});

	it('maps owner -> committers and block -> position', () => {
		const c = nodeToCandidate(node('id1', 'OWNER', { device: 'reference@1.0', timestamp: '3' }, 100), 4);
		expect(c.committers).toEqual(['OWNER']);
		expect(c.position).toEqual({ block: 100, index: 4 });
		expect(c.message.timestamp).toBe('3');
		expect(c.id).toBe('id1');
	});

	it('sorts unconfirmed (no block) txs last', () => {
		const c = nodeToCandidate(node('id2', 'OWNER', {}), 0);
		expect(c.position.block).toBe(Number.MAX_SAFE_INTEGER);
	});
});

describe('discoverSets pagination', () => {
	it('walks every page and assigns a running index', async () => {
		const pages = [
			{
				hasNextPage: true,
				edges: [
					{ cursor: 'c0', node: node('a', 'O', { device: 'reference@1.0', 'reference-id': 'R' }, 1) },
					{ cursor: 'c1', node: node('b', 'O', { device: 'reference@1.0', 'reference-id': 'R' }, 2) },
				],
			},
			{ hasNextPage: false, edges: [{ cursor: 'c2', node: node('c', 'O', { device: 'reference@1.0', 'reference-id': 'R' }, 3) }] },
		];
		let call = 0;
		const fetchImpl = (async () => {
			const page = pages[Math.min(call, pages.length - 1)]!;
			call++;
			return new Response(JSON.stringify({ data: { transactions: { pageInfo: { hasNextPage: page.hasNextPage }, edges: page.edges } } }), {
				status: 200,
				headers: { 'content-type': 'application/json' },
			});
		}) as unknown as typeof fetch;

		const out = await discoverSets({ endpoint: 'https://gw/graphql', fetch: fetchImpl, referenceId: 'R', authority: 'O' });
		expect(call).toBe(2);
		expect(out.map((c) => c.id)).toEqual(['a', 'b', 'c']);
		expect(out.map((c) => c.position.index)).toEqual([0, 1, 2]);
	});

	it('honors an explicit maxPages cap', async () => {
		let call = 0;
		const fetchImpl = (async () => {
			call++;
			return new Response(
				JSON.stringify({
					data: {
						transactions: {
							pageInfo: { hasNextPage: true },
							edges: [{ cursor: `c${call}`, node: node(`id-${call}`, 'O', { device: 'reference@1.0', 'reference-id': 'R' }, call) }],
						},
					},
				}),
				{ status: 200, headers: { 'content-type': 'application/json' } },
			);
		}) as unknown as typeof fetch;

		const out = await discoverSets({ endpoint: 'https://gw/graphql', fetch: fetchImpl, referenceId: 'R', authority: 'O', maxPages: 2 });
		expect(call).toBe(2);
		expect(out.map((c) => c.id)).toEqual(['id-1', 'id-2']);
	});

	it('re-checks reference-id locally and treats the reference device tag as optional', async () => {
		const edges = [
			{ cursor: 'c0', node: node('wrong-ref', 'O', { device: 'reference@1.0', 'reference-id': 'OTHER' }, 1) },
			{ cursor: 'c1', node: node('wrong-device', 'O', { device: 'other@1.0', 'reference-id': 'R' }, 2) },
			{ cursor: 'c2', node: node('ok-old', 'O', { device: 'reference@1.0', 'reference-id': 'R' }, 3) },
			{ cursor: 'c3', node: node('ok-new', 'O', { 'reference-id': 'R' }, 4) },
		];
		const fetchImpl = (async () =>
			new Response(JSON.stringify({ data: { transactions: { pageInfo: { hasNextPage: false }, edges } } }), {
				status: 200,
				headers: { 'content-type': 'application/json' },
			})) as unknown as typeof fetch;

		const out = await discoverSets({ endpoint: 'https://gw/graphql', fetch: fetchImpl, referenceId: 'R', authority: 'O' });
		expect(out.map((c) => c.id)).toEqual(['ok-old', 'ok-new']);
	});
});

describe('discoverReferencesByAuthority', () => {
	it('finds bootstrap-published and user-published refs with matching authority tags', async () => {
		const ownerSigned = node('owned-init', 'AUTH', { device: 'reference@1.0', authority: 'AUTH' }, 1);
		const bootstrapSigned = node('bootstrap-init', PHASE2_BOOTSTRAP_OWNER, { device: 'reference@1.0', authority: 'AUTH' }, 2);
		const setByAuth = node('not-init', 'AUTH', { device: 'reference@1.0', 'reference-id': 'R' }, 3);
		const otherAuthority = node('other-auth', PHASE2_BOOTSTRAP_OWNER, { device: 'reference@1.0', authority: 'OTHER' }, 4);
		const unexpectedPublisher = node('unexpected-publisher', 'EVIL', { device: 'reference@1.0', authority: 'AUTH' }, 5);
		const missingAuthority = node('missing-authority', 'AUTH', { device: 'reference@1.0' }, 6);

		const fetchImpl = (async (_url: string, init?: RequestInit) => {
			return new Response(
				JSON.stringify({
					data: {
						transactions: {
							pageInfo: { hasNextPage: false },
							edges: [bootstrapSigned, ownerSigned, setByAuth, otherAuthority, unexpectedPublisher, missingAuthority].map((n, i) => ({
								cursor: `c${i}`,
								node: n,
							})),
						},
					},
				}),
				{ status: 200, headers: { 'content-type': 'application/json' } },
			);
		}) as unknown as typeof fetch;

		const refs = await discoverReferencesByAuthority({ endpoint: 'https://gw/graphql', fetch: fetchImpl, authority: 'AUTH' });
		expect(refs.map((r) => r.id).sort()).toEqual(['bootstrap-init', 'owned-init']);
	});
});

describe('discoverReferencesByAuthority over many pages', () => {
	/** A gateway with `count` inits for AUTH, 100 a page, that applies `owners` when the query names it. */
	function listing(count: number, foreign = 0) {
		const rows = [
			...Array.from({ length: count }, (_, index) => node(`ref-${index}`, PHASE2_BOOTSTRAP_OWNER, { device: 'reference@1.0', authority: 'AUTH' }, 10)),
			...Array.from({ length: foreign }, (_, index) => node(`foreign-${index}`, 'MINER', { device: 'reference@1.0', authority: 'AUTH' }, 9)),
		];
		const queries: string[] = [];
		const fetchImpl = (async (_url: string, init?: RequestInit) => {
			const { query } = JSON.parse(String(init?.body)) as { query: string };
			queries.push(query);
			const owners = /owners: (\[[^\]]*\])/.exec(query)?.[1];
			const allowed = owners ? new Set(JSON.parse(owners) as string[]) : undefined;
			const matching = rows.filter((row) => !allowed || allowed.has(row.owner!.address!));
			const after = /after: "([^"]+)"/.exec(query)?.[1];
			const start = after ? matching.findIndex((row) => row.id === after) + 1 : 0;
			const page = matching.slice(start, start + 100);
			return Response.json({
				data: { transactions: { pageInfo: { hasNextPage: start + 100 < matching.length }, edges: page.map((row) => ({ cursor: row.id, node: row })) } },
			});
		}) as unknown as typeof fetch;
		return { fetchImpl, queries };
	}

	it('asks only for inits its trusted publishers or the authority signed, so others cost nothing', async () => {
		const { fetchImpl, queries } = listing(16, 53_000);
		const refs = await discoverReferencesByAuthority({ endpoint: 'https://gw/graphql', fetch: fetchImpl, authority: 'AUTH' });
		expect(refs).toHaveLength(16);
		expect(queries).toHaveLength(1);
		expect(queries[0]).toContain(`owners: ${JSON.stringify(['AUTH', PHASE2_BOOTSTRAP_OWNER])}`);
	});

	it('reads past the former 100-page cap', async () => {
		expect(
			await discoverReferencesByAuthority({ endpoint: 'https://gw/graphql', fetch: listing(15_050).fetchImpl, authority: 'AUTH' })
		).toHaveLength(15_050);
	});

	it('reports a scan that ran out of its page budget instead of hiding it', async () => {
		const onTruncated = vi.fn();
		const refs = await discoverReferencesByAuthority({
			endpoint: 'https://gw/graphql',
			fetch: listing(2_500).fetchImpl,
			authority: 'AUTH',
			maxPages: 20,
			onTruncated,
		});
		expect(refs).toHaveLength(2_000);
		expect(onTruncated).toHaveBeenCalledWith({ authority: 'AUTH', pages: 20, references: 2_000 });

		const complete = vi.fn();
		await discoverReferencesByAuthority({ endpoint: 'https://gw/graphql', fetch: listing(2_000).fetchImpl, authority: 'AUTH', maxPages: 20, onTruncated: complete });
		expect(complete).not.toHaveBeenCalled();
	});
});
