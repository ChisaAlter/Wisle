# Desktop 80-Session Switch Perf (win32/x64)

- Revision: `cc518659c4f` | MeasuredAt: `2026-12-18T01:34:22.137Z`
- Seeded: **80** V4 Zstd sessions (perf-giant-160 events=1561) | Mode: `report-only` | Budget profile: `final`

## 1. Timing, Rendering & Main-Thread Hotspots

| Scenario | T_ack (ms) | T_content (ms) | paintedMs | LongTasks (n / ms) | RecalcStyle (n / ms) | findNextMatchSync (ms) | Nodes (Δ) |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| cold_switch_4 | 272.3 | 277.7 | 353.7 | 2 / 235 | 23 / 64.2 | 0 | 4725 (+1737) |
| cold_switch_30 | 131.3 | 132.1 | 172.4 | 1 / 69 | 10 / 23 | 0 | 5206 (+481) |
| cold_switch_80 | 103.6 | 104.4 | 155.6 | 1 / 61 | 12 / 21.4 | 0 | 6050 (+844) |
| cold_switch_160 | 195.5 | 196.4 | 294.2 | 2 / 165 | 13 / 25.9 | 0 | 7453 (+1403) |
| warm_switch_30 | 40.4 | 41.7 | 72.5 | 0 / 0 | 6 / 13 | 0 | 7473 (+20) |
| warm_switch_160 | 83.5 | 84.6 | 133.8 | 1 / 85 | 6 / 19.1 | 0 | 7521 (+48) |
| new_session_reuse_blank | 176.7 | 178.1 | 258.4 | 1 / 153 | 30 / 49.4 | 0 | 6323 (-1198) |

## 2. Exact Network & WebSocket Counts

| Scenario | /remote/machines | /remote/status | /acp/catalog | sweepQuiet | commands/list | skills/list | follow/readOpen RTT (ms) | ensureBlank (n / ms) | WS open / cancel |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| cold_switch_4 | 0 | 0 | 0 | 0 | 0 | 0 | 32.5 | 0 / n/a | 1 / 0 |
| cold_switch_30 | 0 | 0 | 0 | 0 | 0 | 0 | 45.7 | 0 / n/a | 1 / 0 |
| cold_switch_80 | 0 | 0 | 0 | 0 | 0 | 0 | 31.3 | 0 / n/a | 1 / 0 |
| cold_switch_160 | 0 | 0 | 0 | 0 | 0 | 0 | 44.8 | 0 / n/a | 1 / 0 |
| warm_switch_30 | 0 | 0 | 0 | 0 | 0 | 0 | n/a | 0 / n/a | 0 / 0 |
| warm_switch_160 | 0 | 0 | 0 | 0 | 0 | 0 | n/a | 0 / n/a | 0 / 0 |
| new_session_reuse_blank | 0 | 0 | 0 | 0 | 0 | 0 | n/a | 0 / n/a | 0 / 0 |

## 2.5 End-to-End navigationId Read Trace Breakdown

| Scenario | Endpoint | Source | stat (ms) | read (ms) | decode (ms) | prepare (ms) | proj (ms) | page (ms) | hostTotal (ms) | host->rendererQueue (ms) | clientRtt (ms) | payload (KiB) |
| --- | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| cold_switch_4 | session/readOpen | read-model | 0.71 | 0 | 0 | 0 | 0.13 | 0.56 | 1.81 | 46 | 56.3 | 11 |
| cold_switch_30 | session/readOpen | read-model | 2.28 | 0.98 | 2.15 | 0 | 0.09 | 0.4 | 7.19 | 27 | 41.1 | 20.9 |
| cold_switch_80 | session/readOpen | read-model | 1.07 | 0.43 | 1.35 | 0 | 0.09 | 0.33 | 3.8 | 18 | 27.4 | 21 |
| cold_switch_160 | session/readOpen | read-model | 1.81 | 1.45 | 1.7 | 0 | 0.07 | 0.44 | 7.46 | 47 | 62.8 | 21.3 |
| new_session_reuse_blank | session/ensureBlank | live | 0 | 0.17 | 0 | 0 | 1.83 | 0.13 | 2.34 | 6 | 23.2 | 0.3 |

## 3. Warm Thrash x10 Growth Slope

| Metric | Value |
| --- | ---: |
| p50 / p95 / max paintedMs | 57.5 / 83.3 / 83.3 |
| DOM growth (%) / slope (nodes/switch) | 2.71% / 20 |
| Listeners growth (%) / slope (per switch) | 16.34% / 13 |
| Total LongTasks / findNextMatchSync (ms) | 0 / 0 |

## 4. Budget Diff Check

| Scenario | Metric | Observed | Budget | Delta | Status |
| --- | --- | ---: | ---: | ---: | --- |
| cold_switch_4 | paintedMs | 353.7 | 150 | +203.7 | OVER BUDGET |
| cold_switch_4 | longTaskCount | 2 | 0 | +2 | OVER BUDGET |
| cold_switch_4 | findNextMatchSyncMs | 0 | 0 | 0 | PASS |
| cold_switch_4 | dshRemoteMachines | 0 | 0 | 0 | PASS |
| cold_switch_4 | dshRemoteStatus | 0 | 0 | 0 | PASS |
| cold_switch_4 | dshAcpCatalog | 0 | 0 | 0 | PASS |
| cold_switch_4 | sweepQuietBotChats | 0 | 0 | 0 | PASS |
| cold_switch_4 | commandsList | 0 | 0 | 0 | PASS |
| cold_switch_4 | skillsList | 0 | 0 | 0 | PASS |
| cold_switch_4 | sessionFollowRttMs | 32.5 | 70 | -37.5 | PASS |
| cold_switch_30 | paintedMs | 172.4 | 150 | +22.4 | OVER BUDGET |
| cold_switch_30 | longTaskCount | 1 | 0 | +1 | OVER BUDGET |
| cold_switch_30 | findNextMatchSyncMs | 0 | 0 | 0 | PASS |
| cold_switch_30 | dshRemoteMachines | 0 | 0 | 0 | PASS |
| cold_switch_30 | dshRemoteStatus | 0 | 0 | 0 | PASS |
| cold_switch_30 | dshAcpCatalog | 0 | 0 | 0 | PASS |
| cold_switch_30 | sweepQuietBotChats | 0 | 0 | 0 | PASS |
| cold_switch_30 | commandsList | 0 | 0 | 0 | PASS |
| cold_switch_30 | skillsList | 0 | 0 | 0 | PASS |
| cold_switch_30 | sessionFollowRttMs | 45.7 | 70 | -24.3 | PASS |
| cold_switch_80 | paintedMs | 155.6 | 150 | +5.6 | OVER BUDGET |
| cold_switch_80 | longTaskCount | 1 | 0 | +1 | OVER BUDGET |
| cold_switch_80 | findNextMatchSyncMs | 0 | 0 | 0 | PASS |
| cold_switch_80 | dshRemoteMachines | 0 | 0 | 0 | PASS |
| cold_switch_80 | dshRemoteStatus | 0 | 0 | 0 | PASS |
| cold_switch_80 | dshAcpCatalog | 0 | 0 | 0 | PASS |
| cold_switch_80 | sweepQuietBotChats | 0 | 0 | 0 | PASS |
| cold_switch_80 | commandsList | 0 | 0 | 0 | PASS |
| cold_switch_80 | skillsList | 0 | 0 | 0 | PASS |
| cold_switch_80 | sessionFollowRttMs | 31.3 | 70 | -38.7 | PASS |
| cold_switch_160 | paintedMs | 294.2 | 150 | +144.2 | OVER BUDGET |
| cold_switch_160 | longTaskCount | 2 | 0 | +2 | OVER BUDGET |
| cold_switch_160 | findNextMatchSyncMs | 0 | 0 | 0 | PASS |
| cold_switch_160 | dshRemoteMachines | 0 | 0 | 0 | PASS |
| cold_switch_160 | dshRemoteStatus | 0 | 0 | 0 | PASS |
| cold_switch_160 | dshAcpCatalog | 0 | 0 | 0 | PASS |
| cold_switch_160 | sweepQuietBotChats | 0 | 0 | 0 | PASS |
| cold_switch_160 | commandsList | 0 | 0 | 0 | PASS |
| cold_switch_160 | skillsList | 0 | 0 | 0 | PASS |
| cold_switch_160 | sessionFollowRttMs | 44.8 | 70 | -25.2 | PASS |
| warm_switch_30 | paintedMs | 72.5 | 50 | +22.5 | OVER BUDGET |
| warm_switch_30 | recalcStyleMs | 13 | 8 | +5 | OVER BUDGET |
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
| warm_switch_160 | paintedMs | 133.8 | 50 | +83.8 | OVER BUDGET |
| warm_switch_160 | recalcStyleMs | 19.1 | 8 | +11.1 | OVER BUDGET |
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
| new_session_reuse_blank | paintedMs | 258.4 | 67 | +191.4 | OVER BUDGET |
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
| warm_thrash_10 | p95PaintedMs | 83.3 | 50 | +33.3 | OVER BUDGET |
| warm_thrash_10 | domGrowthPct | 2.71 | 5 | -2.29 | PASS |
| warm_thrash_10 | listenerGrowthPct | 16.34 | 5 | +11.34 | OVER BUDGET |
| warm_thrash_10 | longTaskCount | 0 | 0 | 0 | PASS |
| warm_thrash_10 | findNextMatchSyncMs | 0 | 0 | 0 | PASS |
