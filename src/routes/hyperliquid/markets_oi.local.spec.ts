import { describe, expect, it } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { normalizeSQL } from '../../sql/index.js';
import query from './markets_oi.sql' with { type: 'text' };

// Executes the real query against isolated local tables, without production credentials.
// CLICKHOUSE_LOCAL_BIN=clickhouse bun test src/routes/hyperliquid/markets_oi.local.spec.ts
const clickhouse = process.env.CLICKHOUSE_LOCAL_BIN;
const fixture = `
CREATE DATABASE hc;
CREATE FUNCTION dex_from_coin AS coin -> multiIf(
    position(coin, ':') > 0, splitByChar(':', coin)[1], startsWith(coin, '#'), 'outcome', startsWith(coin, '@'), 'spot', 'perps');
CREATE TABLE hc.funding_deltas (
    timestamp DateTime('UTC'), coin LowCardinality(String), szi Float64, funding_amount Float64, funding_rate Float64
) ENGINE=MergeTree ORDER BY (coin, timestamp);
CREATE TABLE hc.state_open_interest (
    timestamp DateTime('UTC'), interval_min UInt16, dex LowCardinality(String), coin LowCardinality(String),
    sum_szi_observations SimpleAggregateFunction(sum, Float64), sum_abs_szi_observations SimpleAggregateFunction(sum, Float64),
    sum_long_szi_observations SimpleAggregateFunction(sum, Float64), sum_short_szi_observations SimpleAggregateFunction(sum, Float64),
    total_funding SimpleAggregateFunction(sum, Float64), positive_funding SimpleAggregateFunction(sum, Float64),
    negative_funding SimpleAggregateFunction(sum, Float64), avg_funding_rate AggregateFunction(avg, Float64),
    funding_events SimpleAggregateFunction(sum, UInt64), long_positions SimpleAggregateFunction(sum, UInt64),
    short_positions SimpleAggregateFunction(sum, UInt64)
) ENGINE=AggregatingMergeTree ORDER BY (interval_min, dex, coin, timestamp);
-- Keeps the parts of one snapshot apart, as between merges in production.
SYSTEM STOP MERGES hc.state_open_interest;
CREATE MATERIALIZED VIEW hc.mv_state_open_interest TO hc.state_open_interest AS
SELECT
    arrayJoin([1, 5, 10, 30, 60, 240, 1440, 10080]) AS interval_min,
    toDateTime(intDiv(toUInt32(f.timestamp), interval_min * 60) * interval_min * 60, 'UTC') AS timestamp,
    dex_from_coin(f.coin) AS dex, f.coin AS coin,
    sum(f.szi) AS sum_szi_observations, sum(abs(f.szi)) AS sum_abs_szi_observations,
    sum(if(f.szi > 0, f.szi, 0)) AS sum_long_szi_observations, sum(if(f.szi < 0, f.szi, 0)) AS sum_short_szi_observations,
    sum(f.funding_amount) AS total_funding, sum(if(f.funding_amount > 0, f.funding_amount, 0)) AS positive_funding,
    sum(if(f.funding_amount < 0, f.funding_amount, 0)) AS negative_funding, avgState(f.funding_rate) AS avg_funding_rate,
    count() AS funding_events, countIf(f.szi > 0) AS long_positions, countIf(f.szi < 0) AS short_positions
FROM hc.funding_deltas AS f WHERE f.szi != 0
GROUP BY interval_min, dex, coin, timestamp;
CREATE TABLE hc.state_spot_pair_names (coin String, market_name String) ENGINE=ReplacingMergeTree ORDER BY coin;

-- Hourly snapshots from 2026-01-01 00:00 (a Thursday, when weekly bars start) to 2026-01-08 05:00.
-- At hour h, one account is long h + 1 and one is short h + 1, inserted separately; a second long of 10 joins
-- in every hour but the last of each day, so the number of positions changes too.
INSERT INTO hc.funding_deltas SELECT toDateTime('2026-01-01 00:00:00', 'UTC') + number * 3600, 'BTC', number + 1, -2, number FROM numbers(174);
INSERT INTO hc.funding_deltas SELECT toDateTime('2026-01-01 00:00:00', 'UTC') + number * 3600, 'BTC', -(number + 1), 3, number FROM numbers(174);
INSERT INTO hc.funding_deltas SELECT toDateTime('2026-01-01 00:00:00', 'UTC') + number * 3600, 'BTC', 10, -1, number FROM numbers(174) WHERE number % 24 != 23;
-- A market whose last snapshot of the day is at 05:00.
INSERT INTO hc.funding_deltas SELECT toDateTime('2026-01-01 00:00:00', 'UTC') + number * 3600, 'xyz:GOLD', number + 1, 1, 0.5 FROM numbers(6);
`;

interface Bar {
    timestamp: string;
    coin: string;
    market_name: string;
    dex: string;
    interval_min: number;
    open_interest: number;
    net_position: number;
    long_size: number;
    short_size: number;
    long_positions: number;
    short_positions: number;
    funding_rate: number;
    total_funding: number;
    positive_funding: number;
    negative_funding: number;
    funding_events: number;
}

function run(params: Record<string, string> = {}): Bar[] {
    const defaults = {
        db_hypercore: 'hc',
        coin: "['BTC']",
        dex: '[]',
        interval: '60',
        start_time: '\\N',
        end_time: '\\N',
        limit: '1000',
        offset: '0',
    };
    // Recent versions keep databases between runs unless each run has its own path.
    const path = mkdtempSync(join(tmpdir(), 'markets-oi-'));
    const result = spawnSync(
        clickhouse ?? 'clickhouse',
        [
            'local',
            '--multiquery',
            '--path',
            path,
            ...Object.entries({ ...defaults, ...params }).map(([k, v]) => `--param_${k}=${v}`),
        ],
        {
            input: `${fixture}\n${normalizeSQL(query)}\nFORMAT JSONEachRow SETTINGS output_format_json_quote_64bit_integers = 0;`,
            encoding: 'utf8',
            timeout: 60000,
        }
    );
    rmSync(path, { recursive: true, force: true });
    if (result.error) throw result.error;
    if (result.status !== 0) throw new Error(result.stderr);
    return result.stdout
        .trim()
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line));
}

const DAY = '1440';

describe.skipIf(!clickhouse)('Hyperliquid open interest on local tables', () => {
    it('adds up one snapshot at 1h', () => {
        const rows = run();
        expect(rows).toHaveLength(174);
        expect(rows.at(-1)).toEqual({
            timestamp: '2026-01-01 00:00:00',
            coin: 'BTC',
            market_name: 'BTC',
            dex: 'perps',
            interval_min: 60,
            open_interest: 12,
            net_position: 10,
            long_size: 11,
            short_size: -1,
            long_positions: 2,
            short_positions: 1,
            funding_rate: 0,
            total_funding: 0,
            positive_funding: 3,
            negative_funding: -3,
            funding_events: 3,
        });
    });

    it.each(['240', DAY, '10080'])('returns the last 1h snapshot of each %s-minute bar', (interval) => {
        const hourly = run();
        const seconds = Number(interval) * 60;
        const bars = run({ interval });
        expect(bars).toHaveLength(Math.ceil((174 * 3600) / seconds));
        for (const bar of bars) {
            const start = Date.parse(`${bar.timestamp}Z`) / 1000;
            const inBar = hourly.filter((h) => {
                const t = Date.parse(`${h.timestamp}Z`) / 1000;
                return t >= start && t < start + seconds;
            });
            // Hourly rows are newest first.
            const last = inBar[0] as Bar;
            const sum = (field: 'total_funding' | 'funding_events') => inBar.reduce((acc, h) => acc + h[field], 0);
            const rate = inBar.reduce((acc, h) => acc + h.funding_rate * h.funding_events, 0) / sum('funding_events');
            expect(bar).toMatchObject({
                open_interest: last.open_interest,
                net_position: last.net_position,
                long_size: last.long_size,
                short_size: last.short_size,
                long_positions: last.long_positions,
                short_positions: last.short_positions,
                interval_min: Number(interval),
                total_funding: sum('total_funding'),
                funding_events: sum('funding_events'),
            });
            expect(bar.funding_rate).toBeCloseTo(rate, 9);
        }
    });

    it('uses the latest snapshot there is when a bar is incomplete', () => {
        expect(run({ coin: "['xyz:GOLD']", interval: DAY })).toMatchObject([
            { market_name: 'GOLD', dex: 'xyz', open_interest: 6, long_positions: 1, funding_events: 6 },
        ]);
    });

    it('filters and pages whole bars, by the time they start', () => {
        const days = (rows: Bar[]) => rows.map((r) => r.timestamp.slice(0, 10));
        // 2026-01-02 00:00:01 <= bar start < 2026-01-04 12:00:00: the day of January 4 is still complete.
        const rows = run({ interval: DAY, start_time: '1767312001', end_time: '1767528000' });
        expect(days(rows)).toEqual(['2026-01-04', '2026-01-03']);
        expect(rows[0]?.open_interest).toBe(192);
        expect(days(run({ interval: DAY, limit: '2', offset: '1' }))).toEqual(['2026-01-07', '2026-01-06']);
        expect(run({ dex: "['xyz']" })).toEqual([]);
    });

    it('reads shorter intervals at their own resolution', () => {
        const rows = run({ interval: '5', limit: '1' });
        expect(rows).toMatchObject([{ timestamp: '2026-01-08 05:00:00', interval_min: 5, open_interest: 358 }]);
    });
});
