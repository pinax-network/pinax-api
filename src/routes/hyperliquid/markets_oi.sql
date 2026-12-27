/*
Funding is paid every hour, and each payment is a snapshot of all open positions. state_open_interest
sums every snapshot in a bar, so its position columns only hold open interest up to the 1h interval.
Longer bars are built from the 1h rows instead: positions come from the last snapshot of the bar,
funding from all of them.
*/
WITH
    {interval:UInt32} * 60 AS bar_seconds,
    snapshots AS (
        SELECT
            coin,
            timestamp                                             AS snapshot_time,
            toDateTime(intDiv(toUInt32(timestamp), bar_seconds) * bar_seconds, 'UTC') AS bar_time,
            sum(sum_abs_szi_observations)                         AS snapshot_open_interest,
            sum(sum_szi_observations)                             AS snapshot_net_position,
            sum(sum_long_szi_observations)                        AS snapshot_long_size,
            sum(sum_short_szi_observations)                       AS snapshot_short_size,
            sum(long_positions)                                   AS snapshot_long_positions,
            sum(short_positions)                                  AS snapshot_short_positions,
            avgMergeState(avg_funding_rate)                       AS snapshot_funding_rate,
            sum(total_funding)                                    AS snapshot_total_funding,
            sum(positive_funding)                                 AS snapshot_positive_funding,
            sum(negative_funding)                                 AS snapshot_negative_funding,
            sum(funding_events)                                   AS snapshot_funding_events
        FROM {db_hypercore:Identifier}.state_open_interest
        WHERE coin IN {coin:Array(String)}
          AND interval_min = least({interval:UInt32}, 60)
          AND (empty({dex:Array(String)}) OR dex_from_coin(coin) IN {dex:Array(String)})
          AND (isNull({start_time:Nullable(UInt64)}) OR bar_time >= toDateTime({start_time:Nullable(UInt64)}))
          AND (isNull({end_time:Nullable(UInt64)})   OR bar_time <  toDateTime({end_time:Nullable(UInt64)}))
        GROUP BY coin, timestamp
    )
SELECT
    s.bar_time                                                    AS timestamp,
    s.coin                                                        AS coin,
    any(if(empty(n.market_name),
           substring(s.coin, position(s.coin, ':') + 1),
           n.market_name))                                        AS market_name,
    dex_from_coin(s.coin)                                         AS dex,
    {interval:UInt32}                                             AS interval_min,
    argMax(s.snapshot_open_interest, s.snapshot_time)             AS open_interest,
    argMax(s.snapshot_net_position, s.snapshot_time)              AS net_position,
    argMax(s.snapshot_long_size, s.snapshot_time)                 AS long_size,
    argMax(s.snapshot_short_size, s.snapshot_time)                AS short_size,
    argMax(s.snapshot_long_positions, s.snapshot_time)            AS long_positions,
    argMax(s.snapshot_short_positions, s.snapshot_time)           AS short_positions,
    avgMerge(s.snapshot_funding_rate)                             AS funding_rate,
    sum(s.snapshot_total_funding)                                 AS total_funding,
    sum(s.snapshot_positive_funding)                              AS positive_funding,
    sum(s.snapshot_negative_funding)                              AS negative_funding,
    sum(s.snapshot_funding_events)                                AS funding_events
FROM snapshots AS s
LEFT JOIN {db_hypercore:Identifier}.state_spot_pair_names AS n FINAL ON n.coin = s.coin
GROUP BY s.coin, s.bar_time
ORDER BY s.bar_time DESC
LIMIT {limit:UInt64}
OFFSET {offset:UInt64}
