import { describe, expect, it } from 'bun:test';
import { spawnSync } from 'node:child_process';
import query from './svm.sql' with { type: 'text' };

// Executes the real query against isolated local tables, without production credentials.
// CLICKHOUSE_LOCAL_BIN=clickhouse bun test src/routes/transfers/svm.local.spec.ts
const clickhouse = process.env.CLICKHOUSE_LOCAL_BIN;
const fixture = `
CREATE DATABASE transfers;
CREATE DATABASE meta;
CREATE DATABASE accounts;
CREATE TABLE transfers.blocks (block_num UInt32, timestamp DateTime('UTC')) ENGINE=MergeTree ORDER BY block_num;
CREATE TABLE transfers.transfers (
    block_num UInt32, timestamp DateTime('UTC'), minute UInt32 MATERIALIZED toRelativeMinuteNum(timestamp),
    transaction_index UInt32, instruction_index UInt32, stack_height UInt32,
    signature String, fee_payer String, signer String, signers Array(String),
    fee UInt64, compute_units_consumed UInt64, program_id String,
    authority String, multisig_authority Array(String), source String, destination String,
    amount UInt64, mint String, decimals Nullable(UInt8)
) ENGINE=MergeTree ORDER BY (timestamp, block_num, transaction_index, instruction_index);
CREATE TABLE meta.metadata (mint String, name String, symbol String, uri String, timestamp DateTime) ENGINE=MergeTree ORDER BY mint;
CREATE TABLE accounts.decimals_state (mint String, decimals UInt8) ENGINE=MergeTree ORDER BY mint;
INSERT INTO transfers.transfers
    SELECT 100 + n, toDateTime('2026-09-01 00:00:00', 'UTC') + n * 60, 0, 0, 1,
           concat('sig-', toString(n)), 'payer', 'payer', ['payer'], 5000, 1000, 'program',
           'authority', [], if(n % 3 = 0, 'source-x', 'source-y'), 'destination',
           1000000000, if(n % 2 = 0, 'mint-a', 'mint-b'), NULL
    FROM (SELECT number AS n FROM numbers(12));
-- Token account 'acct-w' on both sides (mint-c): sends, receives, a self-transfer, and a minute where it does both.
INSERT INTO transfers.transfers (block_num, timestamp, transaction_index, instruction_index, stack_height, signature,
    fee_payer, signer, signers, fee, compute_units_consumed, program_id, authority, multisig_authority, source, destination,
    amount, mint, decimals)
    SELECT block_num, toDateTime(ts, 'UTC'), 0, 0, 1, sig, 'payer', 'payer', ['payer'], 5000, 1000, 'program', 'authority', [],
           src, dst, 1000000000, 'mint-c', NULL
    FROM VALUES('block_num UInt32, ts String, sig String, src String, dst String',
        (200, '2026-09-02 00:00:00', 'w-sent', 'acct-w', 'acct-p'),
        (201, '2026-09-02 00:01:00', 'w-received', 'acct-q', 'acct-w'),
        (202, '2026-09-02 00:02:00', 'w-self', 'acct-w', 'acct-w'),
        (203, '2026-09-02 00:03:00', 'unrelated', 'acct-p', 'acct-q'),
        (204, '2026-09-02 00:04:00', 'w-both-sent', 'acct-w', 'acct-q'),
        (205, '2026-09-02 00:04:10', 'w-both-received', 'acct-q', 'acct-w'));
-- Token account 'acct-v': one mint-d transfer, then 10 newer minutes where it sends AND receives mint-e only.
INSERT INTO transfers.transfers (block_num, timestamp, transaction_index, instruction_index, stack_height, signature,
    fee_payer, signer, signers, fee, compute_units_consumed, program_id, authority, multisig_authority, source, destination,
    amount, mint, decimals)
    SELECT 300 + n, ts, 0, 0, 1, concat('v-', toString(n)), 'payer', 'payer', ['payer'], 5000, 1000, 'program', 'authority', [],
           if(n % 2 = 0, 'acct-v', 'acct-z'), if(n % 2 = 0, 'acct-z', 'acct-v'), 1000000000, if(n = 0, 'mint-d', 'mint-e'), NULL
    FROM (SELECT number AS n, toDateTime('2026-09-03 00:00:00', 'UTC') + intDiv(number + 1, 2) * 60 + number AS ts FROM numbers(21));
INSERT INTO meta.metadata VALUES ('mint-a','Token A','AAA','',now()),('mint-b','Token B','BBB','',now());
INSERT INTO accounts.decimals_state VALUES ('mint-a',6),('mint-b',9);
`;

interface Transfer {
    signature: string;
    mint: string;
    symbol: string | null;
    decimals: number | null;
    value: number;
}

function run(params: Record<string, string> = {}): Transfer[] {
    const defaults = {
        db_transfers: 'transfers',
        db_metadata: 'meta',
        db_accounts: 'accounts',
        network: 'solana',
        signature: '[]',
        address: '[]',
        source: '[]',
        destination: '[]',
        mint: '[]',
        authority: '[]',
        program_id: '[]',
        fee_payer: '[]',
        signer: '[]',
        start_time: '\\N',
        end_time: '\\N',
        start_block: '\\N',
        end_block: '\\N',
        limit: '10',
        offset: '0',
    };
    const result = spawnSync(
        clickhouse ?? 'clickhouse',
        ['local', '--multiquery', ...Object.entries({ ...defaults, ...params }).map(([k, v]) => `--param_${k}=${v}`)],
        { input: `${fixture}\n${query}\nFORMAT JSONEachRow;`, encoding: 'utf8', timeout: 15000 }
    );
    if (result.error) throw result.error;
    if (result.status !== 0) throw new Error(result.stderr);
    return result.stdout
        .trim()
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line));
}

const signatures = (rows: Transfer[]) => rows.map((r) => r.signature);

describe.skipIf(!clickhouse)('SVM transfers on local tables', () => {
    it('returns the newest transfers for a mint, enriched from metadata and decimals', () => {
        const rows = run({ mint: "['mint-a']", limit: '3' });
        expect(signatures(rows)).toEqual(['sig-10', 'sig-8', 'sig-6']);
        for (const row of rows) expect([row.symbol, row.decimals, row.value]).toEqual(['AAA', 6, 1000]);
    });

    it('enriches every mint on the page when it spans several tokens', () => {
        const rows = run({ source: "['source-x']" });
        expect(signatures(rows)).toEqual(['sig-9', 'sig-6', 'sig-3', 'sig-0']);
        expect(rows.map((r) => [r.symbol, r.decimals])).toEqual([
            ['BBB', 9],
            ['AAA', 6],
            ['BBB', 9],
            ['AAA', 6],
        ]);
    });

    it('matches address as source or destination in one response, newest first', () => {
        expect(signatures(run({ address: "['acct-w']" }))).toEqual([
            'w-both-received',
            'w-both-sent',
            'w-self',
            'w-received',
            'w-sent',
        ]);
    });

    it('returns a self-transfer once', () => {
        expect(signatures(run({ address: "['acct-w']" })).filter((sig) => sig === 'w-self')).toEqual(['w-self']);
    });

    it('combines address with source or destination as AND', () => {
        expect(signatures(run({ address: "['acct-w']", source: "['acct-q']" }))).toEqual([
            'w-both-received',
            'w-received',
        ]);
        expect(signatures(run({ address: "['acct-w']", destination: "['acct-w']" }))).toEqual([
            'w-both-received',
            'w-self',
            'w-received',
        ]);
        expect(signatures(run({ address: "['acct-w']", source: "['acct-p']" }))).toEqual([]);
    });

    // Each candidate minute must count once for `address`: counted once per side, the 10 newer minutes where
    // 'acct-v' sends and receives mint-e would pass `count() >= 2` for address + mint and fill the 10-minute cap.
    it('counts a minute once for address when the account is on both sides', () => {
        expect(signatures(run({ address: "['acct-v']", mint: "['mint-d']", limit: '1' }))).toEqual(['v-0']);
    });

    it('paginates and intersects several filters', () => {
        expect(signatures(run({ mint: "['mint-a']", limit: '2', offset: '2' }))).toEqual(['sig-6', 'sig-4']);
        expect(signatures(run({ mint: "['mint-a']", source: "['source-x']" }))).toEqual(['sig-6', 'sig-0']);
    });
});
