# Desktop 80-Session Switch Perf (win32/x64)

- Revision: `cc518659c4f` | MeasuredAt: `2026-12-18T00:22:41.866Z`
- Seeded: **80** V4 Zstd sessions (perf-giant-160 events=1561) | Mode: `gate` | Budget profile: `final`

## 1. Timing, Rendering & Main-Thread Hotspots

| Scenario | T_ack (ms) | T_content (ms) | paintedMs | LongTasks (n / ms) | RecalcStyle (n / ms) | findNextMatchSync (ms) | Nodes (Δ) |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| cold_switch_4 | 119.3 | 404.2 | 569.3 | 3 / 482 | 31 / 90.1 | 0 | 4246 (+1007) |
| cold_switch_30 | 64.5 | 263 | 337.5 | 2 / 235 | 20 / 66.9 | 0 | 3808 (-438) |
| cold_switch_80 | 57.1 | 220.9 | 302 | 2 / 197 | 24 / 64.7 | 0 | 4941 (+1133) |
| cold_switch_160 | 52.1 | 209.7 | 299.4 | 2 / 184 | 21 / 65.7 | 0 | 6074 (+1133) |
| warm_switch_30 | 65.5 | 90 | 118 | 1 / 90 | 34 / 46.3 | 0 | 6693 (+619) |
| warm_switch_160 | 82 | 83.3 | 112.7 | 1 / 84 | 27 / 60.5 | 0 | 7727 (+1034) |
| new_session_reuse_blank | 110.2 | 143.6 | 171 | 1 / 124 | 25 / 56.3 | 0 | 7896 (+169) |

## 2. Exact Network & WebSocket Counts

| Scenario | /remote/machines | /remote/status | /acp/catalog | sweepQuiet | commands/list | skills/list | follow/readOpen RTT (ms) | ensureBlank (n / ms) | WS open / cancel |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| cold_switch_4 | 0 | 0 | 0 | 0 | 0 | 0 | 233.1 | 0 / n/a | 1 / 0 |
| cold_switch_30 | 0 | 0 | 0 | 0 | 0 | 0 | 183.5 | 0 / n/a | 1 / 0 |
| cold_switch_80 | 0 | 0 | 0 | 0 | 0 | 0 | 146.4 | 0 / n/a | 1 / 0 |
| cold_switch_160 | 0 | 0 | 0 | 0 | 0 | 0 | 143.8 | 0 / n/a | 1 / 0 |
| warm_switch_30 | 0 | 0 | 0 | 0 | 0 | 0 | n/a | 0 / n/a | 0 / 0 |
| warm_switch_160 | 0 | 0 | 0 | 0 | 0 | 0 | n/a | 0 / n/a | 0 / 0 |
| new_session_reuse_blank | 0 | 0 | 0 | 0 | 0 | 0 | n/a | 0 / n/a | 0 / 0 |

## 2.5 End-to-End navigationId Read Trace Breakdown

| Scenario | Endpoint | Source | stat (ms) | read (ms) | decode (ms) | prepare (ms) | proj (ms) | page (ms) | hostTotal (ms) | host->rendererQueue (ms) | clientRtt (ms) | payload (KiB) |
| --- | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| cold_switch_4 | session/readOpen | read-model | 1.05 | 0 | 0 | 0 | 0.08 | 0.76 | 2.5 | 175 | 194.7 | 11 |
| cold_switch_30 | session/readOpen | read-model | 1.19 | 0.37 | 2.79 | 0 | 0.1 | 0.67 | 6.48 | 100 | 118.4 | 20.9 |
| cold_switch_80 | session/readOpen | read-model | 1.15 | 0.51 | 1.66 | 0 | 0.06 | 0.63 | 4.54 | 92 | 105.1 | 21 |
| cold_switch_160 | session/readOpen | read-model | 1.19 | 0.32 | 1.45 | 0 | 0.05 | 0.33 | 3.89 | 89 | 101.8 | 21.3 |
| new_session_reuse_blank | session/ensureBlank | live | 0 | 0.06 | 0 | 0 | 1.14 | 0.13 | 1.55 | 7 | 20 | 0.3 |

## 3. Warm Thrash x10 Growth Slope

| Metric | Value |
| --- | ---: |
| p50 / p95 / max paintedMs | 141.4 / 188.8 / 188.8 |
| DOM growth (%) / slope (nodes/switch) | 79.86% / 833.85 |
| Listeners growth (%) / slope (per switch) | 89.61% / 200.12 |
| Total LongTasks / findNextMatchSync (ms) | 10 / 0 |

## 4. Budget Diff Check

| Scenario | Metric | Observed | Budget | Delta | Status |
| --- | --- | ---: | ---: | ---: | --- |
| cold_switch_4 | paintedMs | 569.3 | 150 | +419.3 | OVER BUDGET |
| cold_switch_4 | longTaskCount | 3 | 0 | +3 | OVER BUDGET |
| cold_switch_4 | findNextMatchSyncMs | 0 | 0 | 0 | PASS |
| cold_switch_4 | dshRemoteMachines | 0 | 0 | 0 | PASS |
| cold_switch_4 | dshRemoteStatus | 0 | 0 | 0 | PASS |
| cold_switch_4 | dshAcpCatalog | 0 | 0 | 0 | PASS |
| cold_switch_4 | sweepQuietBotChats | 0 | 0 | 0 | PASS |
| cold_switch_4 | commandsList | 0 | 0 | 0 | PASS |
| cold_switch_4 | skillsList | 0 | 0 | 0 | PASS |
| cold_switch_4 | sessionFollowRttMs | 233.1 | 70 | +163.1 | OVER BUDGET |
| cold_switch_30 | paintedMs | 337.5 | 150 | +187.5 | OVER BUDGET |
| cold_switch_30 | longTaskCount | 2 | 0 | +2 | OVER BUDGET |
| cold_switch_30 | findNextMatchSyncMs | 0 | 0 | 0 | PASS |
| cold_switch_30 | dshRemoteMachines | 0 | 0 | 0 | PASS |
| cold_switch_30 | dshRemoteStatus | 0 | 0 | 0 | PASS |
| cold_switch_30 | dshAcpCatalog | 0 | 0 | 0 | PASS |
| cold_switch_30 | sweepQuietBotChats | 0 | 0 | 0 | PASS |
| cold_switch_30 | commandsList | 0 | 0 | 0 | PASS |
| cold_switch_30 | skillsList | 0 | 0 | 0 | PASS |
| cold_switch_30 | sessionFollowRttMs | 183.5 | 70 | +113.5 | OVER BUDGET |
| cold_switch_80 | paintedMs | 302 | 150 | +152 | OVER BUDGET |
| cold_switch_80 | longTaskCount | 2 | 0 | +2 | OVER BUDGET |
| cold_switch_80 | findNextMatchSyncMs | 0 | 0 | 0 | PASS |
| cold_switch_80 | dshRemoteMachines | 0 | 0 | 0 | PASS |
| cold_switch_80 | dshRemoteStatus | 0 | 0 | 0 | PASS |
| cold_switch_80 | dshAcpCatalog | 0 | 0 | 0 | PASS |
| cold_switch_80 | sweepQuietBotChats | 0 | 0 | 0 | PASS |
| cold_switch_80 | commandsList | 0 | 0 | 0 | PASS |
| cold_switch_80 | skillsList | 0 | 0 | 0 | PASS |
| cold_switch_80 | sessionFollowRttMs | 146.4 | 70 | +76.4 | OVER BUDGET |
| cold_switch_160 | paintedMs | 299.4 | 150 | +149.4 | OVER BUDGET |
| cold_switch_160 | longTaskCount | 2 | 0 | +2 | OVER BUDGET |
| cold_switch_160 | findNextMatchSyncMs | 0 | 0 | 0 | PASS |
| cold_switch_160 | dshRemoteMachines | 0 | 0 | 0 | PASS |
| cold_switch_160 | dshRemoteStatus | 0 | 0 | 0 | PASS |
| cold_switch_160 | dshAcpCatalog | 0 | 0 | 0 | PASS |
| cold_switch_160 | sweepQuietBotChats | 0 | 0 | 0 | PASS |
| cold_switch_160 | commandsList | 0 | 0 | 0 | PASS |
| cold_switch_160 | skillsList | 0 | 0 | 0 | PASS |
| cold_switch_160 | sessionFollowRttMs | 143.8 | 70 | +73.8 | OVER BUDGET |
| warm_switch_30 | paintedMs | 118 | 50 | +68 | OVER BUDGET |
| warm_switch_30 | recalcStyleMs | 46.3 | 8 | +38.3 | OVER BUDGET |
| warm_switch_30 | longTaskCount | 1 | 0 | +1 | OVER BUDGET |
| warm_switch_30 | findNextMatchSyncMs | 0 | 0 | 0 | PASS |
| warm_switch_30 | dshRemoteMachines | 0 | 0 | 0 | PASS |
| warm_switch_30 | dshRemoteStatus | 0 | 0 | 0 | PASS |
| warm_switch_30 | dshAcpCatalog | 0 | 0 | 0 | PASS |
| warm_switch_30 | sweepQuietBotChats | 0 | 0 | 0 | PASS |
| warm_switch_30 | commandsList | 0 | 0 | 0 | PASS |
| warm_switch_30 | skillsList | 0 | 0 | 0 | PASS |
| warm_switch_30 | wsOpenCount | 0 | 0 | 0 | PASS |
| warm_switch_30 | wsCancelCount | 0 | 0 | 0 | PASS |
| warm_switch_160 | paintedMs | 112.7 | 50 | +62.7 | OVER BUDGET |
| warm_switch_160 | recalcStyleMs | 60.5 | 8 | +52.5 | OVER BUDGET |
| warm_switch_160 | longTaskCount | 1 | 0 | +1 | OVER BUDGET |
| warm_switch_160 | findNextMatchSyncMs | 0 | 0 | 0 | PASS |
| warm_switch_160 | dshRemoteMachines | 0 | 0 | 0 | PASS |
| warm_switch_160 | dshRemoteStatus | 0 | 0 | 0 | PASS |
| warm_switch_160 | dshAcpCatalog | 0 | 0 | 0 | PASS |
| warm_switch_160 | sweepQuietBotChats | 0 | 0 | 0 | PASS |
| warm_switch_160 | commandsList | 0 | 0 | 0 | PASS |
| warm_switch_160 | skillsList | 0 | 0 | 0 | PASS |
| warm_switch_160 | wsOpenCount | 0 | 0 | 0 | PASS |
| warm_switch_160 | wsCancelCount | 0 | 0 | 0 | PASS |
| new_session_reuse_blank | paintedMs | 171 | 67 | +104 | OVER BUDGET |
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
| warm_thrash_10 | p95PaintedMs | 188.8 | 50 | +138.8 | OVER BUDGET |
| warm_thrash_10 | domGrowthPct | 79.86 | 5 | +74.86 | OVER BUDGET |
| warm_thrash_10 | listenerGrowthPct | 89.61 | 5 | +84.61 | OVER BUDGET |
| warm_thrash_10 | longTaskCount | 10 | 0 | +10 | OVER BUDGET |
| warm_thrash_10 | findNextMatchSyncMs | 0 | 0 | 0 | PASS |
