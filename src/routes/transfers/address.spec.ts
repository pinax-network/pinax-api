import { describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import evmQuery from './evm.sql' with { type: 'text' };
import evmNativeQuery from './evm_native.sql' with { type: 'text' };
import svmQuery from './svm.sql' with { type: 'text' };
import svmNativeQuery from './svm_native.sql' with { type: 'text' };

// `address` matches either side of a transfer. These checks run without ClickHouse; the `*.local.spec.ts`
// files next to this one execute the same queries against local tables when CLICKHOUSE_LOCAL_BIN is set.

/** Comments removed and whitespace collapsed, so the checks see only SQL. */
function flatten(sql: string) {
    return sql
        .replace(/\/\*[\s\S]*?\*\//g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
}

/** Body of a top-level CTE: from `<name> AS` up to the next CTE name. */
function cte(sql: string, name: string, next: string) {
    const start = sql.indexOf(`${name} AS`);
    const end = sql.indexOf(`${next} AS`, start);
    expect(start).toBeGreaterThanOrEqual(0);
    expect(end).toBeGreaterThan(start);
    return sql.slice(start, end);
}

const ADDRESS = '{address:Array(String)}';

const SQL_CASES = [
    {
        name: 'evm.sql',
        query: evmQuery,
        table: 'transfers',
        sides: ['`from`', '`to`'],
        others: ['from_address', 'to_address'],
    },
    {
        name: 'evm_native.sql',
        query: evmNativeQuery,
        table: 'native_transfers',
        sides: ['`from`', '`to`'],
        others: ['from_address', 'to_address'],
    },
    {
        name: 'svm.sql',
        query: svmQuery,
        table: 'transfers',
        sides: ['source', 'destination'],
        others: ['source', 'destination'],
    },
    {
        name: 'svm_native.sql',
        query: svmNativeQuery,
        table: 'native_transfers',
        sides: ['source', 'destination'],
        others: ['source', 'destination'],
    },
] as const;

for (const { name, query, table, sides, others } of SQL_CASES) {
    describe(`transfers address filter SQL: ${name}`, () => {
        const sql = flatten(query);
        const [first, second] = sides;

        it('counts address as one active filter', () => {
            const activeFilters = cte(sql, 'active_filters', 'minutes_union');
            expect(activeFilters.split(`notEmpty(${ADDRESS})`)).toHaveLength(2);
        });

        it('takes the address minutes from one single-column lookup per side, de-duplicated', () => {
            const minutesUnion = cte(sql, 'minutes_union', 'start_ts');
            const lookup = (side: string) =>
                `SELECT minute FROM {db_transfers:Identifier}.${table} WHERE (notEmpty(${ADDRESS}) AND ${side} IN ${ADDRESS}) GROUP BY minute`;
            // The outer GROUP BY makes a minute where the address is on both sides count once against `n`.
            expect(minutesUnion).toContain(
                `SELECT minute FROM ( ${lookup(first)} UNION ALL ${lookup(second)} ) GROUP BY minute`
            );
            // An OR, or a NOT IN guard, would stop each lookup from matching its by-minute projection.
            expect(minutesUnion).not.toContain(' OR ');
            expect(minutesUnion).not.toContain('NOT IN');
        });

        it('checks rows for either side, AND-ed with the single-side filters', () => {
            const filteredTransfers = sql.slice(sql.indexOf('filtered_transfers AS'));
            expect(filteredTransfers).toContain(
                `AND (empty(${ADDRESS}) OR ${first} IN ${ADDRESS} OR ${second} IN ${ADDRESS}) AND`
            );
            for (const [index, param] of others.entries()) {
                expect(filteredTransfers).toContain(
                    `(empty({${param}:Array(String)}) OR ${sides[index]} IN {${param}:Array(String)})`
                );
            }
        });
    });
}

// Route level: each transfers route accepts `address`, validates it, and forwards it to the query.
// A separate process gets its own config (networks are read from DBS_CONFIG_PATH at import time), and
// makeUsageQueryJson is replaced so nothing contacts ClickHouse.
const EVM_A = '0xD8DA6BF26964AF9D7EED9E03E53415D37AA96045';
const EVM_B = '0xdadb0d80178819f2319190d340ce9a924f783711';
const SVM_A = 'HuxWhQJLCvuuSzHuBkHX1PVJ2LrpVz8GnTCaEkMRKgM1';
const SVM_B = 'AtpmmidnYUTC1w62zHXfeXygDFQG8H2CU2fseFLwHiat';

const ROUTE_CASES = [
    { path: '/v1/evm/transfers', file: 'evm.ts', network: 'mainnet', a: EVM_A, b: EVM_B, side: 'from_address' },
    {
        path: '/v1/evm/transfers/native',
        file: 'evm_native.ts',
        network: 'mainnet',
        a: EVM_A,
        b: EVM_B,
        side: 'from_address',
    },
    { path: '/v1/svm/transfers', file: 'svm.ts', network: 'solana', a: SVM_A, b: SVM_B, side: 'source' },
    { path: '/v1/svm/transfers/native', file: 'svm_native.ts', network: 'solana', a: SVM_A, b: SVM_B, side: 'source' },
] as const;

interface RouteResult {
    status: number;
    body: { code?: string; message?: string };
    params: Record<string, unknown> | null;
}

function requestRoutes(requests: Array<{ path: string; file: string; query: string }>): RouteResult[] {
    const dir = mkdtempSync(join(tmpdir(), 'pinax-transfers-address-'));
    const configPath = join(dir, 'dbs.json');
    writeFileSync(
        configPath,
        JSON.stringify({
            clusters: { test: { url: 'http://127.0.0.1:1' } },
            networks: {
                mainnet: { type: 'evm', cluster: 'test', transfers: 'transfers' },
                solana: {
                    type: 'svm',
                    cluster: 'test',
                    transfers: 'transfers',
                    metadata: 'metadata',
                    accounts: 'accounts',
                },
            },
        })
    );
    try {
        const child = Bun.spawnSync(
            [
                process.execPath,
                '--eval',
                `
                import { mock } from 'bun:test';
                const calls = [];
                mock.module('./src/handleQuery.ts', () => ({
                    makeUsageQueryJson: async (_c, _queries, params) => { calls.push(params); return { data: [] }; },
                    handleUsageQueryError: (c, result) => c.json(result),
                }));
                mock.module('@pinax/graph-networks-registry', () => ({
                    NetworksRegistry: { fromLatestVersion: async () => ({ getNetworkByGraphId: () => undefined }) },
                }));
                const { Hono } = await import('hono');
                const requests = ${JSON.stringify(requests)};
                const results = [];
                for (const { path, file, query } of requests) {
                    const app = new Hono().route(path, (await import('./src/routes/transfers/' + file)).default);
                    calls.length = 0;
                    const res = await app.request(path + '?' + query);
                    results.push({ status: res.status, body: await res.json(), params: calls[0] ?? null });
                }
                // The app logger also writes to stdout, so tag the line carrying the results.
                console.log('ROUTE_RESULTS ' + JSON.stringify(results));
                `,
            ],
            {
                cwd: join(import.meta.dir, '../../..'),
                env: { ...process.env, DBS_CONFIG_PATH: configPath, SKIP_NETWORKS_VALIDATION: 'true' },
                stdout: 'pipe',
                stderr: 'pipe',
                timeout: 20_000,
            }
        );
        expect(child.stderr.toString()).toBe('');
        expect(child.exitCode).toBe(0);
        const line = child.stdout
            .toString()
            .split('\n')
            .find((l) => l.startsWith('ROUTE_RESULTS '));
        expect(line).toBeDefined();
        return JSON.parse((line as string).slice('ROUTE_RESULTS '.length));
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
}

describe('transfers address filter routes', () => {
    const requests = ROUTE_CASES.flatMap(({ path, file, network, a, b, side }) => [
        { path, file, query: `network=${network}&address=${a},${b}` },
        { path, file, query: `network=${network}&address=${a}&${side}=${b}` },
        { path, file, query: `network=${network}&address=not-an-address` },
        { path, file, query: `network=${network}` },
    ]);
    let results: RouteResult[] = [];

    it('runs every route request in a configured process', () => {
        results = requestRoutes(requests);
        expect(results).toHaveLength(requests.length);
    }, 25_000);

    for (const [index, { path, a, b, side }] of ROUTE_CASES.entries()) {
        const at = (offset: number) => results[index * 4 + offset] as RouteResult;
        const normalized = (value: string) => (path.includes('/evm/') ? value.toLowerCase() : value);

        it(`GET ${path} forwards a batched address`, () => {
            expect(at(0).status).toBe(200);
            expect(at(0).params?.address).toEqual([normalized(a), normalized(b)]);
        });

        it(`GET ${path} forwards address alongside ${side}`, () => {
            expect(at(1).status).toBe(200);
            expect(at(1).params?.address).toEqual([normalized(a)]);
            expect(at(1).params?.[side]).toEqual([normalized(b)]);
        });

        it(`GET ${path} rejects an invalid address`, () => {
            expect(at(2).status).toBe(400);
            expect(at(2).body.code).toBe('bad_query_input');
            expect(at(2).body.message).toContain('address');
            expect(at(2).params).toBeNull();
        });

        it(`GET ${path} defaults address to an empty filter`, () => {
            expect(at(3).status).toBe(200);
            expect(at(3).params?.address).toEqual([]);
        });
    }
});
