WITH
/* 1) Count how many filters are active */
active_filters AS
(
    SELECT
        toUInt8(notEmpty({signature:Array(String)})) +
        toUInt8(notEmpty({address:Array(String)})) +
        toUInt8(notEmpty({source:Array(String)})) +
        toUInt8(notEmpty({destination:Array(String)})) +
        toUInt8(notEmpty({fee_payer:Array(String)})) +
        toUInt8(notEmpty({signer:Array(String)}))
    AS n
),
/* 2) Union minutes from only active filters */
minutes_union AS
(
    /*
        `address` (source OR destination) is ONE active filter. Its minutes are the union of the
        source lookup (prj_source_by_minute) and the destination lookup (prj_destination_by_minute),
        de-duplicated by the outer GROUP BY so a minute where the account is on both sides counts
        once against `n` in filtered_minutes. Each inner branch filters a single column, so each one
        is still answered by its own projection: a `source IN x OR destination IN x` lookup would
        match neither projection and scan the table.
    */
    SELECT minute
    FROM
    (
        SELECT minute
        FROM {db_transfers:Identifier}.native_transfers
        WHERE (notEmpty({address:Array(String)}) AND source IN {address:Array(String)})
        GROUP BY minute

        UNION ALL

        SELECT minute
        FROM {db_transfers:Identifier}.native_transfers
        WHERE (notEmpty({address:Array(String)}) AND destination IN {address:Array(String)})
        GROUP BY minute
    )
    GROUP BY minute

    UNION ALL

    SELECT minute
    FROM {db_transfers:Identifier}.native_transfers
    WHERE (notEmpty({source:Array(String)}) AND source IN {source:Array(String)})
    GROUP BY minute

    UNION ALL

    SELECT minute
    FROM {db_transfers:Identifier}.native_transfers
    WHERE (notEmpty({destination:Array(String)}) AND destination IN {destination:Array(String)})
    GROUP BY minute

    UNION ALL

    SELECT minute
    FROM {db_transfers:Identifier}.native_transfers
    WHERE (notEmpty({signature:Array(String)}) AND signature IN {signature:Array(String)})
    GROUP BY minute

    UNION ALL

    SELECT minute
    FROM {db_transfers:Identifier}.native_transfers
    WHERE (notEmpty({fee_payer:Array(String)}) AND fee_payer IN {fee_payer:Array(String)})
    GROUP BY minute

    UNION ALL

    SELECT minute
    FROM {db_transfers:Identifier}.native_transfers
    WHERE (notEmpty({signer:Array(String)}) AND signer IN {signer:Array(String)})
    GROUP BY minute
),
/*
    Unified timestamp resolution for start_time/end_time and start_block/end_block.
    Uses coalesce instead of `isNull(X) OR timestamp >= (subquery)` because
    the OR pattern prevents ClickHouse from recognizing a clean primary-key range.
    greatest/least picks the tighter bound when both are provided.
    clamped_start_ts ensures the scan window is at most 1 hour wide when no filters are provided.
*/
start_ts AS (
    SELECT greatest(
        coalesce(toDateTime({start_time:Nullable(UInt64)}), toDateTime(0)),
        coalesce((SELECT timestamp FROM {db_transfers:Identifier}.blocks WHERE block_num >= {start_block:Nullable(UInt64)} ORDER BY block_num ASC LIMIT 1), toDateTime(0))
    ) AS ts
),
end_ts AS (
    SELECT least(
        coalesce(toDateTime({end_time:Nullable(UInt64)}), now()),
        coalesce((SELECT timestamp FROM {db_transfers:Identifier}.blocks WHERE block_num <= {end_block:Nullable(UInt64)} ORDER BY block_num DESC LIMIT 1), now())
    ) AS ts
),
clamped_start_ts AS (
    SELECT if(
        (SELECT n FROM active_filters) > 0,
        (SELECT ts FROM start_ts),
        greatest((SELECT ts FROM start_ts), (SELECT ts FROM end_ts) - INTERVAL 1 HOUR)
    ) AS ts
),
/* 3) Intersect: keep only buckets present in ALL active filters, bounded by requested time window */
filtered_minutes AS
(
    SELECT minute FROM minutes_union
    WHERE minute >= toRelativeMinuteNum((SELECT ts FROM clamped_start_ts))
      AND minute <= toRelativeMinuteNum((SELECT ts FROM end_ts))
    GROUP BY minute
    HAVING count() >= (SELECT n FROM active_filters)
    ORDER BY minute DESC
    LIMIT 1 BY minute
    LIMIT if(
        (SELECT n FROM active_filters) <= 1,
        toUInt64({limit:UInt64}) + toUInt64({offset:UInt64}),           /* safe to limit if there is 1 active filter */
        (toUInt64({limit:UInt64}) + toUInt64({offset:UInt64})) * 10     /* unsafe limit with a multiplier - usually safe but find a way to early return */
    )
),
filtered_transfers AS
(
    SELECT
        block_num,
        timestamp,
        signature,
        transaction_index,
        instruction_index,
        stack_height,
        source,
        destination,
        fee_payer,
        signer,
        signers,
        lamports,
        fee,
        compute_units_consumed
    FROM {db_transfers:Identifier}.native_transfers t
    WHERE
            ((SELECT n FROM active_filters) = 0 OR toRelativeMinuteNum(timestamp) IN (SELECT minute FROM filtered_minutes))

        /* Primary-key pruning via unified timestamp bounds from start_ts/end_ts/clamped_start_ts CTEs */
        AND timestamp >= (SELECT ts FROM clamped_start_ts)
        AND timestamp <= (SELECT ts FROM end_ts)

        /* Fine-grained block_num exclusion — only rows on the exact boundary second are checked */
        AND NOT (isNotNull({start_block:Nullable(UInt32)}) AND timestamp = (SELECT ts FROM clamped_start_ts) AND block_num < {start_block:Nullable(UInt32)})
        AND NOT (isNotNull({end_block:Nullable(UInt32)})   AND timestamp = (SELECT ts FROM end_ts)           AND block_num > {end_block:Nullable(UInt32)})

        /* Apply filters */
        AND (empty({signature:Array(String)}) OR signature IN {signature:Array(String)})
        /* Row check only: the minute IN above already narrowed the read to the per-side minutes.
           One row is tested once, so a self-transfer (source = destination = address) is returned once. */
        AND (empty({address:Array(String)}) OR source IN {address:Array(String)} OR destination IN {address:Array(String)})
        AND (empty({source:Array(String)}) OR source IN {source:Array(String)})
        AND (empty({destination:Array(String)}) OR destination IN {destination:Array(String)})
        AND (empty({fee_payer:Array(String)}) OR fee_payer IN {fee_payer:Array(String)})
        AND (empty({signer:Array(String)}) OR signer IN {signer:Array(String)})
    ORDER BY timestamp DESC, block_num DESC, transaction_index DESC, instruction_index DESC
    LIMIT   {limit:UInt64}
    OFFSET  {offset:UInt64}
)
SELECT
    /* block */
    block_num,
    t.timestamp AS datetime,
    toUnixTimestamp(t.timestamp) AS timestamp,

    /* transaction */
    signature,
    transaction_index,
    instruction_index,
    stack_height,
    fee_payer,
    signer,
    signers,

    /* fee */
    fee,
    compute_units_consumed,

    /* transfer */
    '11111111111111111111111111111111' AS program_id,
    'So11111111111111111111111111111111111111111' AS mint,
    source,
    destination,

    /* amount */
    toString(t.lamports) AS amount,
    t.lamports / pow(10, 9) AS value,
    9 AS decimals,

    /* metadata */
    'Native' AS name,
    'SOL' AS symbol,

    /* network */
    {network:String} AS network
FROM filtered_transfers AS t
ORDER BY timestamp DESC, block_num DESC, transaction_index DESC, instruction_index DESC
