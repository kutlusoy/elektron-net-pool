# Elektron Net - `elektron-net-pool` Optimization To-Do

- **Version:** 0.1
- **Date:** December 7, 2026
- **Audience:** `elektron-net-pool` developers, pool operators
- **Status:** open list for the next updates, not scheduled. Pool optimization is second priority for now.
- **Evidence:** `elektron-net` `doc-elektron/benchmark-results-pq-pool-load.md`, section "Complete re-run against the validated node" (hungry miners) and the section for `pool`. Test: `test/functional/mining_pool_pq_mixed_load.py` (`POOL=pool`, `MIX`, `MINERS`, `PROBE_MS`).
- **See also:** `guideline-pool-registry-reporting.md`, `elektron-net` `doc-elektron/guideline-attestation-batch-rpc.md`

---

## Where the pool stands

`pool` (solo, one coinbase per miner) asks the node for all templates of a block with one `getattestationbatch` call. Up to 300 miners at about 3,600 shares per second it is fine (0.15 to 0.29 % stale work, no duplicate share). With 1,000 miners the new job of a block takes 1.9 s with a full PQ block at normal load, which is 0.67 % stale work. With 1,000 hungry miners at about 4,000 shares per second the new job needs 87 s, stale work is 13.4 % and the process uses 299 s of CPU for 5 blocks. Peak memory is 935 MB at 1,000 miners with PQ-only blocks.

## 1. Job before shares (high)

- **Why:** One Node.js thread does share handling and job distribution. Under load the `mining.notify` of a new block waits behind the shares of the old job (87 s at 1,000 hungry miners).
- **How:** Send the jobs of a new block first, then work the share queue in time-boxed slices (`setImmediate` between slices).
- **Target:** at most 1 s until all 1,000 miners hold the job at 4,000 shares per second, stale work below 0.5 %.

## 2. Share validation in worker threads (high)

- **Why:** Hashing and the difficulty check are CPU work on the main thread (299 s for 5 blocks at 1,000 miners).
- **How:** `worker_threads` pool for header building, hashing and the difficulty check; the main thread keeps the job table, the duplicate check and the sockets.
- **Target:** at least 8,000 shares per second with 1,000 miners, as `photonpool` does.

## 3. Memory per miner template (medium)

- **Why:** The pool holds one template per miner address: 935 MB at 1,000 miners with PQ-only blocks. All templates of a batch share the same transaction list, but each miner still keeps its own coinbase and merkle data.
- **How:** Keep the decoded transaction parts once per block (already done through the `WeakMap`), and build the per-miner part (coinbase and merkle branch) lazily when a miner needs it; free the previous block's data when the next one is complete.
- **Target:** below 500 MB at 1,000 miners with full PQ blocks.

## 4. Job latency of the batch call (medium)

- **Why:** At a new block the pool waits for the answer of the node for all 1,000 candidates (1.9 s at 1,000 miners with a full block; 0.3 to 0.5 s at 100 to 300). The node builds one coinbase variant and attestation per candidate.
- **How:** Ask in chunks and send the job to the miners of a chunk as soon as it arrives (the first chunk after about 0.3 s, not the last one after 1.9 s); order the miners by recent activity so that active ones come first. The node side is tracked in `elektron-net`.
- **Target:** half of the miners hold the job after 0.5 s, all after 1.5 s at 1,000 miners.

## 5. Concurrency limit towards the node (low)

- **Why:** The node refuses RPC calls above its work queue with HTTP 503, and `getattestationbatch` allows two concurrent calls. The pool now keeps at most 8 single `getblocktemplate` calls in flight (`TEMPLATE_RPC_CONCURRENCY`) and asks again on 503, but the numbers (8, 100 ms steps, 8 retries) are guesses.
- **How:** Measure against a busy node (other RPC clients, a wallet, an explorer) and set the defaults from that; log the number of retries.
- **Target:** no miner without a job in a test with a second client calling the node.

## 6. Memory without batching (low)

- **Why:** With batching switched off (`BATCH_WINDOW_MS=0`) the process reached 9.6 GB at 300 miners and a full PQ block (7.5 MB of JSON per template) and was killed by the out-of-memory killer. The same happens with an older node that has no `getattestationbatch` (the pool falls back to single calls for 60 s).
- **How:** In the fallback path decode only what a miner needs and release the template after the job is built; start a warning when the fallback holds more than a set number of templates.
- **Target:** memory below 1 GB at 1,000 miners in the fallback path.

## 7. Pause of new connections (low)

- **Why:** At high load the pool stops accepting connections ("Pausing Stratum accepts"). A restart with 1,000 miners reconnecting at once then looks like an outage.
- **How:** Measure the reconnect time of 1,000 miners under hungry load, tune the thresholds, park instead of refuse.
- **Target:** all miners connected within 30 s after a restart.

## How to check each point

`POOL=pool MIX=mixed MINERS=1000 PQ_TXS=1000 PROBE_MS=250 ROUNDS=5 SKIP_PAYOUT=1` for the hungry case and `MINERS=100 PROBE_MS=10` for 8,000 shares per second; record the numbers in the table of `benchmark-results-pq-pool-load.md`. Nothing here changes a consensus rule; the node validates every block of the pool as before.
