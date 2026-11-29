import { describe, expect, it } from 'bun:test';
import { spawnSync } from 'node:child_process';
import query from './evm_native.sql' with { type: 'text' };

// Executes the real query against isolated local tables, without production credentials.
// CLICKHOUSE_LOCAL_BIN=clickhouse bun test src/routes/transfers/evm_native.local.spec.ts
const clickhouse = process.env.CLICKHOUSE_LOCAL_BIN;
const fixture = `
CREATE DATABASE transfers;
CREATE DATABASE metadata;
CREATE TABLE transfers.blocks (block_num UInt32, timestamp DateTime('UTC')) ENGINE=MergeTree ORDER BY block_num;
CREATE TABLE transfers.native_transfers (
    block_num UInt32, timestamp DateTime('UTC'), minute UInt32, tx_index Nullable(UInt32), tx_hash String,
    call_index Nullable(UInt32), \`from\` String, \`to\` String, amount UInt256, transfer_type String
) ENGINE=MergeTree ORDER BY (minute, timestamp, block_num);
CREATE TABLE metadata.metadata (network String, contract String, block_num UInt32, name String, symbol String, decimals UInt8)
    ENGINE=ReplacingMergeTree(block_num) ORDER BY (network, contract);
-- Wallet 'w' on both sides: sends, receives, a self-transfer, and a minute where it does both.
INSERT INTO transfers.native_transfers
    SELECT block_num, toDateTime(ts, 'UTC'), toRelativeMinuteNum(toDateTime(ts, 'UTC')), 0, tx, NULL, f, t, 1000000000000000000, 'transaction'
    FROM (SELECT * FROM VALUES('block_num UInt32, ts String, tx String, f String, t String',
        (100, '2026-09-01 00:00:00', 'w-sent', 'w', 'p'),
        (101, '2026-09-01 00:01:00', 'w-received', 'q', 'w'),
        (102, '2026-09-01 00:02:00', 'w-self', 'w', 'w'),
        (103, '2026-09-01 00:03:00', 'unrelated', 'p', 'q'),
        (104, '2026-09-01 00:04:00', 'w-both-sent', 'w', 'q'),
        (105, '2026-09-01 00:04:10', 'w-both-received', 'q', 'w')));
-- Wallet 'v': one transfer to 'y', then 10 newer minutes where 'v' sends to and receives from 'z' only.
INSERT INTO transfers.native_transfers
    SELECT 200 + n, ts, toRelativeMinuteNum(ts), 0, concat('v-', toString(n)), NULL,
           if(n % 2 = 0, 'v', 'z'), if(n = 0, 'y', if(n % 2 = 0, 'z', 'v')), 1, 'transaction'
    FROM (SELECT number AS n, toDateTime('2026-09-02 00:00:00', 'UTC') + intDiv(number + 1, 2) * 60 + number AS ts FROM numbers(21));
INSERT INTO metadata.metadata VALUES ('mainnet','0x0000000000000000000000000000000000000000',1,'Ethereum','ETH',18);
`;

// The native metadata join has constant-only ON conditions. The production cluster accepts that, but the
// ClickHouse 25.8 `clickhouse local` this spec was written against rejects it ("Cannot determine join keys"),
// so filter the metadata row first and join it on `true`. The transfer filters under test are unchanged.
const nativeMetadataJoin =
    "LEFT JOIN metadata.metadata AS m FINAL ON m.network = {network:String} AND m.contract = '0x0000000000000000000000000000000000000000'";
const localQuery = query.replace(
    nativeMetadataJoin,
    "LEFT JOIN (SELECT * FROM metadata.metadata FINAL WHERE network = {network:String} AND contract = '0x0000000000000000000000000000000000000000') AS m ON true"
);

interface Transfer {
    transaction_id: string;
    from: string;
    to: string;
    symbol: string | null;
    value: number;
}

function run(params: Record<string, string> = {}): Transfer[] {
    if (localQuery === query) throw new Error('evm_native.sql metadata join changed; update the local rewrite');
    const defaults = {
        db_transfers: 'transfers',
        network: 'mainnet',
        transaction_id: '[]',
        address: '[]',
        from_address: '[]',
        to_address: '[]',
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
        { input: `${fixture}\n${localQuery}\nFORMAT JSONEachRow;`, encoding: 'utf8', timeout: 15000 }
    );
    if (result.error) throw result.error;
    if (result.status !== 0) throw new Error(result.stderr);
    return result.stdout
        .trim()
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line));
}

const ids = (rows: Transfer[]) => rows.map((r) => r.transaction_id);

describe.skipIf(!clickhouse)('EVM native transfers on local tables', () => {
    it('matches address as sender or receiver in one response, newest first', () => {
        const rows = run({ address: "['w']" });
        expect(ids(rows)).toEqual(['w-both-received', 'w-both-sent', 'w-self', 'w-received', 'w-sent']);
        for (const row of rows) expect([row.symbol, row.value]).toEqual(['ETH', 1]);
    });

    it('returns a self-transfer once', () => {
        expect(ids(run({ address: "['w']" })).filter((id) => id === 'w-self')).toEqual(['w-self']);
    });

    it('combines address with from_address or to_address as AND', () => {
        expect(ids(run({ address: "['w']", from_address: "['q']" }))).toEqual(['w-both-received', 'w-received']);
        expect(ids(run({ address: "['w']", to_address: "['w']" }))).toEqual([
            'w-both-received',
            'w-self',
            'w-received',
        ]);
        expect(ids(run({ address: "['w']", from_address: "['p']" }))).toEqual([]);
    });

    it('keeps the single-direction filters unchanged', () => {
        expect(ids(run({ from_address: "['w']" }))).toEqual(['w-both-sent', 'w-self', 'w-sent']);
        expect(ids(run({ to_address: "['w']" }))).toEqual(['w-both-received', 'w-self', 'w-received']);
    });

    // Each candidate minute must count once for `address`: counted once per direction, the 10 newer minutes where
    // 'v' sends and receives would pass `count() >= 2` for address + to_address and fill the 10-minute cap.
    it('counts a minute once for address when the wallet is on both sides', () => {
        expect(ids(run({ address: "['v']", to_address: "['y']", limit: '1' }))).toEqual(['v-0']);
    });
});
