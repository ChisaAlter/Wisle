# Desktop 80-Session Switch Perf (win32/x64)

- Revision: `cc518659c4f` | MeasuredAt: `2026-12-18T02:21:12.711Z`
- Seeded: **80** V4 Zstd sessions (perf-giant-160 events=1561) | Mode: `gate` | Budget profile: `final`

## 1. Timing, Rendering & Main-Thread Hotspots

| Scenario | T_ack (ms) | T_content (ms) | paintedMs | LongTasks (n / ms) | RecalcStyle (n / ms) | findNextMatchSync (ms) | Nodes (Δ) |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| cold_switch_4 | 261.1 | 268.3 | 338.2 | 3 / 223 | 25 / 114 | 0 | 4051 (+1077) |
| cold_switch_30 | 131.4 | 132.5 | 175.7 | 1 / 52 | 16 / 40.4 | 0 | 4532 (+481) |
| cold_switch_80 | 164.5 | 169.6 | 214.3 | 1 / 70 | 14 / 30.2 | 0 | 5292 (+760) |
| cold_switch_160 | 141.1 | 142.8 | 181.7 | 1 / 58 | 14 / 30.5 | 0 | 6052 (+760) |
| warm_switch_30 | 38.2 | 39.4 | 76 | 0 / 0 | 6 / 12.4 | 0 | 6054 (+2) |
| warm_switch_160 | 41.7 | 42.9 | 77.4 | 0 / 0 | 6 / 12.3 | 0 | 6056 (+2) |
| new_session_reuse_blank | 95.5 | 96.5 | 151.3 | 1 / 61 | 22 / 31.7 | 0 | 6134 (+78) |

## 2. Exact Network & WebSocket Counts

| Scenario | /remote/machines | /remote/status | /acp/catalog | sweepQuiet | commands/list | skills/list | follow/readOpen RTT (ms) | ensureBlank (n / ms) | WS open / cancel |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| cold_switch_4 | 0 | 0 | 0 | 0 | 0 | 0 | 49.9 | 0 / n/a | 1 / 0 |
| cold_switch_30 | 0 | 0 | 0 | 0 | 0 | 0 | 35 | 0 / n/a | 1 / 0 |
| cold_switch_80 | 0 | 0 | 0 | 0 | 0 | 0 | 50 | 0 / n/a | 1 / 0 |
| cold_switch_160 | 0 | 0 | 0 | 0 | 0 | 0 | 48.5 | 0 / n/a | 1 / 0 |
| warm_switch_30 | 0 | 0 | 0 | 0 | 0 | 0 | n/a | 0 / n/a | 0 / 0 |
| warm_switch_160 | 0 | 0 | 0 | 0 | 0 | 0 | n/a | 0 / n/a | 0 / 0 |
| new_session_reuse_blank | 0 | 0 | 0 | 0 | 0 | 0 | n/a | 0 / n/a | 0 / 0 |

## 2.5 End-to-End navigationId Read Trace Breakdown

| Scenario | Endpoint | Source | stat (ms) | read (ms) | decode (ms) | prepare (ms) | proj (ms) | page (ms) | hostTotal (ms) | host->rendererQueue (ms) | clientRtt (ms) | payload (KiB) |
| --- | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| cold_switch_4 | session/readOpen | read-model | 0.95 | 0 | 0 | 0 | 0.08 | 0.96 | 2.75 | 33 | 48.5 | 11 |
| cold_switch_30 | session/readOpen | read-model | 1.54 | 0.65 | 2.1 | 0 | 0.07 | 0.49 | 5.99 | 19 | 29.9 | 20.9 |
| cold_switch_80 | session/readOpen | read-model | 3.23 | 1.26 | 2.13 | 0 | 0.11 | 0.37 | 7.94 | 30 | 43.2 | 21 |
| cold_switch_160 | session/readOpen | read-model | 1.07 | 0.63 | 2.07 | 0 | 0.06 | 0.48 | 5.15 | 20 | 30.9 | 21.3 |
| new_session_reuse_blank | session/ensureBlank | live | 0 | 0.06 | 0 | 0 | 1.25 | 0.41 | 1.99 | 6 | 19.5 | 0.3 |

## 3. Warm Thrash x10 Growth Slope

| Metric | Value |
| --- | ---: |
| p50 / p95 / max paintedMs | 69.7 / 134.2 / 134.2 |
| DOM growth (%) / slope (nodes/switch) | 3.62% / 13.51 |
| Listeners growth (%) / slope (per switch) | 17.9% / 14.29 |
| Total LongTasks / findNextMatchSync (ms) | 1 / 0 |

## 4. Budget Diff Check

| Scenario | Metric | Observed | Budget | Delta | Status |
| --- | --- | ---: | ---: | ---: | --- |
| cold_switch_4 | paintedMs | 338.2 | 150 | +188.2 | OVER BUDGET |
| cold_switch_4 | longTaskCount | 3 | 0 | +3 | OVER BUDGET |
| cold_switch_4 | findNextMatchSyncMs | 0 | 0 | 0 | PASS |
| cold_switch_4 | dshRemoteMachines | 0 | 0 | 0 | PASS |
| cold_switch_4 | dshRemoteStatus | 0 | 0 | 0 | PASS |
| cold_switch_4 | dshAcpCatalog | 0 | 0 | 0 | PASS |
| cold_switch_4 | sweepQuietBotChats | 0 | 0 | 0 | PASS |
| cold_switch_4 | commandsList | 0 | 0 | 0 | PASS |
| cold_switch_4 | skillsList | 0 | 0 | 0 | PASS |
| cold_switch_4 | sessionFollowRttMs | 49.9 | 70 | -20.1 | PASS |
| cold_switch_30 | paintedMs | 175.7 | 150 | +25.7 | OVER BUDGET |
| cold_switch_30 | longTaskCount | 1 | 0 | +1 | OVER BUDGET |
| cold_switch_30 | findNextMatchSyncMs | 0 | 0 | 0 | PASS |
| cold_switch_30 | dshRemoteMachines | 0 | 0 | 0 | PASS |
| cold_switch_30 | dshRemoteStatus | 0 | 0 | 0 | PASS |
| cold_switch_30 | dshAcpCatalog | 0 | 0 | 0 | PASS |
| cold_switch_30 | sweepQuietBotChats | 0 | 0 | 0 | PASS |
| cold_switch_30 | commandsList | 0 | 0 | 0 | PASS |
| cold_switch_30 | skillsList | 0 | 0 | 0 | PASS |
| cold_switch_30 | sessionFollowRttMs | 35 | 70 | -35 | PASS |
| cold_switch_80 | paintedMs | 214.3 | 150 | +64.3 | OVER BUDGET |
| cold_switch_80 | longTaskCount | 1 | 0 | +1 | OVER BUDGET |
| cold_switch_80 | findNextMatchSyncMs | 0 | 0 | 0 | PASS |
| cold_switch_80 | dshRemoteMachines | 0 | 0 | 0 | PASS |
| cold_switch_80 | dshRemoteStatus | 0 | 0 | 0 | PASS |
| cold_switch_80 | dshAcpCatalog | 0 | 0 | 0 | PASS |
| cold_switch_80 | sweepQuietBotChats | 0 | 0 | 0 | PASS |
| cold_switch_80 | commandsList | 0 | 0 | 0 | PASS |
| cold_switch_80 | skillsList | 0 | 0 | 0 | PASS |
| cold_switch_80 | sessionFollowRttMs | 50 | 70 | -20 | PASS |
| cold_switch_160 | paintedMs | 181.7 | 150 | +31.7 | OVER BUDGET |
| cold_switch_160 | longTaskCount | 1 | 0 | +1 | OVER BUDGET |
| cold_switch_160 | findNextMatchSyncMs | 0 | 0 | 0 | PASS |
| cold_switch_160 | dshRemoteMachines | 0 | 0 | 0 | PASS |
| cold_switch_160 | dshRemoteStatus | 0 | 0 | 0 | PASS |
| cold_switch_160 | dshAcpCatalog | 0 | 0 | 0 | PASS |
| cold_switch_160 | sweepQuietBotChats | 0 | 0 | 0 | PASS |
| cold_switch_160 | commandsList | 0 | 0 | 0 | PASS |
| cold_switch_160 | skillsList | 0 | 0 | 0 | PASS |
| cold_switch_160 | sessionFollowRttMs | 48.5 | 70 | -21.5 | PASS |
| warm_switch_30 | paintedMs | 76 | 50 | +26 | OVER BUDGET |
| warm_switch_30 | recalcStyleMs | 12.4 | 8 | +4.4 | OVER BUDGET |
| warm_switch_30 | longTaskCount | 0 | 0 | 0 | PASS |
| warm_switch_30 | findNextMatchSyncMs | 0 | 0 | 0 | PASS |
| warm_switch_30 | dshRemoteMachines | 0 | 0 | 0 | PASS |
| warm_switch_30 | dshRemoteStatus | 0 | 0 | 0 | PASS |
| warm_switch_30 | dshAcpCatalog | 0 | 0 | 0 | PASS |
| warm_switch_30 | sweepQuietBotChats | 0 | 0 | 0 | PASS |
| warm_switch_30 | commandsList | 0 | 0 | 0 | PASS |
| warm_switch_30 | skillsList | 0 | 0 | 0 | PASS |
| warm_switch_30 | wsOpenCount | 0 | 0 | 0 | PASS |
| warm_switch_30 | wsCancelCount | 0 | 0 | 0 | PASS |
| warm_switch_160 | paintedMs | 77.4 | 50 | +27.4 | OVER BUDGET |
| warm_switch_160 | recalcStyleMs | 12.3 | 8 | +4.3 | OVER BUDGET |
| warm_switch_160 | longTaskCount | 0 | 0 | 0 | PASS |
| warm_switch_160 | findNextMatchSyncMs | 0 | 0 | 0 | PASS |
| warm_switch_160 | dshRemoteMachines | 0 | 0 | 0 | PASS |
| warm_switch_160 | dshRemoteStatus | 0 | 0 | 0 | PASS |
| warm_switch_160 | dshAcpCatalog | 0 | 0 | 0 | PASS |
| warm_switch_160 | sweepQuietBotChats | 0 | 0 | 0 | PASS |
| warm_switch_160 | commandsList | 0 | 0 | 0 | PASS |
| warm_switch_160 | skillsList | 0 | 0 | 0 | PASS |
| warm_switch_160 | wsOpenCount | 0 | 0 | 0 | PASS |
| warm_switch_160 | wsCancelCount | 0 | 0 | 0 | PASS |
| new_session_reuse_blank | paintedMs | 151.3 | 67 | +84.3 | OVER BUDGET |
| new_session_reuse_blank | longTaskCount | 1 | 0 | +1 | OVER BUDGET |
| new_session_reuse_blank | findNextMatchSyncMs | 0 | 0 | 0 | PASS |
| new_session_reuse_blank | dshRemoteMachines | 0 | 0 | 0 | PASS |
| new_session_reuse_blank | dshRemoteStatus | 0 | 0 | 0 | PASS |
| new_session_reuse_blank | dshAcpCatalog | 0 | 0 | 0 | PASS |
| new_session_reuse_blank | sweepQuietBotChats | 0 | 0 | 0 | PASS |
| new_session_reuse_blank | commandsList | 0 | 0 | 0 | PASS |
| new_session_reuse_blank | skillsList | 0 | 0 | 0 | PASS |
| new_session_reuse_blank | wsOpenCount | 0 | 0 | 0 | PASS |
| new_session_reuse_blank | wsCancelCount | 0 | 0 | 0 | PASS |
| warm_thrash_10 | p95PaintedMs | 134.2 | 50 | +84.2 | OVER BUDGET |
| warm_thrash_10 | domGrowthPct | 3.62 | 5 | -1.38 | PASS |
| warm_thrash_10 | listenerGrowthPct | 17.9 | 5 | +12.9 | OVER BUDGET |
| warm_thrash_10 | longTaskCount | 1 | 0 | +1 | OVER BUDGET |
| warm_thrash_10 | findNextMatchSyncMs | 0 | 0 | 0 | PASS |
