import { describe, expect, it } from 'bun:test';
import { spawnSync } from 'node:child_process';
import query from './svm_native.sql' with { type: 'text' };

// Executes the real query against isolated local tables, without production credentials.
// CLICKHOUSE_LOCAL_BIN=clickhouse bun test src/routes/transfers/svm_native.local.spec.ts
const clickhouse = process.env.CLICKHOUSE_LOCAL_BIN;
const fixture = `
CREATE DATABASE transfers;
CREATE TABLE transfers.blocks (block_num UInt32, timestamp DateTime('UTC')) ENGINE=MergeTree ORDER BY block_num;
CREATE TABLE transfers.native_transfers (
    block_num UInt32, timestamp DateTime('UTC'), minute UInt32 MATERIALIZED toRelativeMinuteNum(timestamp),
    transaction_index UInt32, instruction_index UInt32, stack_height UInt32,
    signature String, fee_payer String, signer String, signers Array(String),
    fee UInt64, compute_units_consumed UInt64, source String, destination String, lamports UInt64
) ENGINE=MergeTree ORDER BY (timestamp, block_num, transaction_index, instruction_index);
-- Account 'acct-w' on both sides: sends, receives, a self-transfer, and a minute where it does both.
INSERT INTO transfers.native_transfers (block_num, timestamp, transaction_index, instruction_index, stack_height,
    signature, fee_payer, signer, signers, fee, compute_units_consumed, source, destination, lamports)
    SELECT block_num, toDateTime(ts, 'UTC'), 0, 0, 1, sig, 'payer', 'payer', ['payer'], 5000, 1000, src, dst, 1000000000
    FROM VALUES('block_num UInt32, ts String, sig String, src String, dst String',
        (100, '2026-09-01 00:00:00', 'w-sent', 'acct-w', 'acct-p'),
        (101, '2026-09-01 00:01:00', 'w-received', 'acct-q', 'acct-w'),
        (102, '2026-09-01 00:02:00', 'w-self', 'acct-w', 'acct-w'),
        (103, '2026-09-01 00:03:00', 'unrelated', 'acct-p', 'acct-q'),
        (104, '2026-09-01 00:04:00', 'w-both-sent', 'acct-w', 'acct-q'),
        (105, '2026-09-01 00:04:10', 'w-both-received', 'acct-q', 'acct-w'));
-- Account 'acct-v': one transfer to 'acct-y', then 10 newer minutes where it sends to and receives from 'acct-z' only.
INSERT INTO transfers.native_transfers (block_num, timestamp, transaction_index, instruction_index, stack_height,
    signature, fee_payer, signer, signers, fee, compute_units_consumed, source, destination, lamports)
    SELECT 200 + n, ts, 0, 0, 1, concat('v-', toString(n)), 'payer', 'payer', ['payer'], 5000, 1000,
           if(n % 2 = 0, 'acct-v', 'acct-z'), if(n = 0, 'acct-y', if(n % 2 = 0, 'acct-z', 'acct-v')), 1
    FROM (SELECT number AS n, toDateTime('2026-09-02 00:00:00', 'UTC') + intDiv(number + 1, 2) * 60 + number AS ts FROM numbers(21));
`;

interface Transfer {
    signature: string;
    symbol: string;
    value: number;
}

function run(params: Record<string, string> = {}): Transfer[] {
    const defaults = {
        db_transfers: 'transfers',
        network: 'solana',
        signature: '[]',
        address: '[]',
        source: '[]',
        destination: '[]',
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

describe.skipIf(!clickhouse)('SVM native transfers on local tables', () => {
    it('matches address as source or destination in one response, newest first', () => {
        const rows = run({ address: "['acct-w']" });
        expect(signatures(rows)).toEqual(['w-both-received', 'w-both-sent', 'w-self', 'w-received', 'w-sent']);
        for (const row of rows) expect([row.symbol, row.value]).toEqual(['SOL', 1]);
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

    it('keeps the single-side filters unchanged', () => {
        expect(signatures(run({ source: "['acct-w']" }))).toEqual(['w-both-sent', 'w-self', 'w-sent']);
        expect(signatures(run({ destination: "['acct-w']" }))).toEqual(['w-both-received', 'w-self', 'w-received']);
    });

    // Each candidate minute must count once for `address`: counted once per side, the 10 newer minutes where
    // 'acct-v' sends and receives would pass `count() >= 2` for address + destination and fill the 10-minute cap.
    it('counts a minute once for address when the account is on both sides', () => {
        expect(signatures(run({ address: "['acct-v']", destination: "['acct-y']", limit: '1' }))).toEqual(['v-0']);
    });
});
