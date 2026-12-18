# Desktop 80-Session Switch Perf (win32/x64)

- Revision: `cc518659c4f` | MeasuredAt: `2026-12-18T00:20:16.713Z`
- Seeded: **80** V4 Zstd sessions (perf-giant-160 events=1561) | Mode: `report-only` | Budget profile: `final`

## 1. Timing, Rendering & Main-Thread Hotspots

| Scenario | T_ack (ms) | T_content (ms) | paintedMs | LongTasks (n / ms) | RecalcStyle (n / ms) | findNextMatchSync (ms) | Nodes (Δ) |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| cold_switch_4 | 162.6 | 490.4 | 692.5 | 4 / 631 | 30 / 100.3 | 0 | 4104 (+1007) |
| cold_switch_30 | 77.8 | 296.7 | 380.4 | 3 / 318 | 22 / 74.5 | 0 | 5224 (+1120) |
| cold_switch_80 | 73.2 | 260.8 | 358.5 | 2 / 234 | 22 / 84.2 | 0 | 6357 (+1133) |
| cold_switch_160 | 90.1 | 691.2 | 1698.8 | 4 / 1563 | 21 / 1735 | 0 | 7490 (+1133) |
| warm_switch_30 | 57.2 | 82.1 | 106.5 | 1 / 82 | 26 / 37.5 | 0 | 8109 (+619) |
| warm_switch_160 | 872 | 873.1 | 1127.4 | 5 / 1930 | 18 / 1808.8 | 0 | 9143 (+1034) |
| new_session_reuse_blank | 83.6 | 931.6 | 1065.6 | 3 / 1023 | 16 / 923.5 | 0 | 3915 (+169) |

## 2. Exact Network & WebSocket Counts

| Scenario | /remote/machines | /remote/status | /acp/catalog | sweepQuiet | commands/list | skills/list | follow/readOpen RTT (ms) | ensureBlank (n / ms) | WS open / cancel |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| cold_switch_4 | 0 | 0 | 0 | 0 | 0 | 0 | 279.9 | 0 / n/a | 1 / 0 |
| cold_switch_30 | 0 | 0 | 0 | 0 | 0 | 0 | 197.4 | 0 / n/a | 1 / 0 |
| cold_switch_80 | 0 | 0 | 0 | 0 | 0 | 0 | 164.3 | 0 / n/a | 1 / 0 |
| cold_switch_160 | 0 | 0 | 0 | 0 | 0 | 0 | 217 | 0 / n/a | 1 / 0 |
| warm_switch_30 | 0 | 0 | 0 | 0 | 0 | 0 | n/a | 0 / n/a | 0 / 0 |
| warm_switch_160 | 0 | 0 | 0 | 0 | 0 | 0 | n/a | 0 / n/a | 0 / 0 |
| new_session_reuse_blank | 0 | 0 | 0 | 0 | 0 | 0 | n/a | 0 / n/a | 0 / 0 |

## 2.5 End-to-End navigationId Read Trace Breakdown

| Scenario | Endpoint | Source | stat (ms) | read (ms) | decode (ms) | prepare (ms) | proj (ms) | page (ms) | hostTotal (ms) | host->rendererQueue (ms) | clientRtt (ms) | payload (KiB) |
| --- | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| cold_switch_4 | session/readOpen | read-model | 3.23 | 0 | 0 | 0 | 0.08 | 1.11 | 5.32 | 217 | 243.5 | 11 |
| cold_switch_30 | session/readOpen | read-model | 0.87 | 0.61 | 1.96 | 0 | 0.07 | 0.39 | 4.92 | 121 | 139.2 | 20.9 |
| cold_switch_80 | session/readOpen | read-model | 0.96 | 1.1 | 1.5 | 0 | 0.06 | 0.38 | 4.7 | 115 | 132 | 21 |
| cold_switch_160 | session/readOpen | read-model | 1.16 | 0.66 | 1.95 | 0 | 0.13 | 0.52 | 5.27 | 571 | 588.7 | 21.3 |
| new_session_reuse_blank | session/ensureBlank | live | 0 | 0.04 | 0 | 0 | 0.71 | 0.14 | 1.1 | 5 | 14.6 | 0.3 |

## 3. Warm Thrash x10 Growth Slope

| Metric | Value |
| --- | ---: |
| p50 / p95 / max paintedMs | 118.3 / 178.3 / 178.3 |
| DOM growth (%) / slope (nodes/switch) | 37.93% / 29.73 |
| Listeners growth (%) / slope (per switch) | 50.47% / 14.95 |
| Total LongTasks / findNextMatchSync (ms) | 10 / 0 |

## 4. Budget Diff Check

| Scenario | Metric | Observed | Budget | Delta | Status |
| --- | --- | ---: | ---: | ---: | --- |
| cold_switch_4 | paintedMs | 692.5 | 150 | +542.5 | OVER BUDGET |
| cold_switch_4 | longTaskCount | 4 | 0 | +4 | OVER BUDGET |
| cold_switch_4 | findNextMatchSyncMs | 0 | 0 | 0 | PASS |
| cold_switch_4 | dshRemoteMachines | 0 | 0 | 0 | PASS |
| cold_switch_4 | dshRemoteStatus | 0 | 0 | 0 | PASS |
| cold_switch_4 | dshAcpCatalog | 0 | 0 | 0 | PASS |
| cold_switch_4 | sweepQuietBotChats | 0 | 0 | 0 | PASS |
| cold_switch_4 | commandsList | 0 | 0 | 0 | PASS |
| cold_switch_4 | skillsList | 0 | 0 | 0 | PASS |
| cold_switch_4 | sessionFollowRttMs | 279.9 | 70 | +209.9 | OVER BUDGET |
| cold_switch_30 | paintedMs | 380.4 | 150 | +230.4 | OVER BUDGET |
| cold_switch_30 | longTaskCount | 3 | 0 | +3 | OVER BUDGET |
| cold_switch_30 | findNextMatchSyncMs | 0 | 0 | 0 | PASS |
| cold_switch_30 | dshRemoteMachines | 0 | 0 | 0 | PASS |
| cold_switch_30 | dshRemoteStatus | 0 | 0 | 0 | PASS |
| cold_switch_30 | dshAcpCatalog | 0 | 0 | 0 | PASS |
| cold_switch_30 | sweepQuietBotChats | 0 | 0 | 0 | PASS |
| cold_switch_30 | commandsList | 0 | 0 | 0 | PASS |
| cold_switch_30 | skillsList | 0 | 0 | 0 | PASS |
| cold_switch_30 | sessionFollowRttMs | 197.4 | 70 | +127.4 | OVER BUDGET |
| cold_switch_80 | paintedMs | 358.5 | 150 | +208.5 | OVER BUDGET |
| cold_switch_80 | longTaskCount | 2 | 0 | +2 | OVER BUDGET |
| cold_switch_80 | findNextMatchSyncMs | 0 | 0 | 0 | PASS |
| cold_switch_80 | dshRemoteMachines | 0 | 0 | 0 | PASS |
| cold_switch_80 | dshRemoteStatus | 0 | 0 | 0 | PASS |
| cold_switch_80 | dshAcpCatalog | 0 | 0 | 0 | PASS |
| cold_switch_80 | sweepQuietBotChats | 0 | 0 | 0 | PASS |
| cold_switch_80 | commandsList | 0 | 0 | 0 | PASS |
| cold_switch_80 | skillsList | 0 | 0 | 0 | PASS |
| cold_switch_80 | sessionFollowRttMs | 164.3 | 70 | +94.3 | OVER BUDGET |
| cold_switch_160 | paintedMs | 1698.8 | 150 | +1548.8 | OVER BUDGET |
| cold_switch_160 | longTaskCount | 4 | 0 | +4 | OVER BUDGET |
| cold_switch_160 | findNextMatchSyncMs | 0 | 0 | 0 | PASS |
| cold_switch_160 | dshRemoteMachines | 0 | 0 | 0 | PASS |
| cold_switch_160 | dshRemoteStatus | 0 | 0 | 0 | PASS |
| cold_switch_160 | dshAcpCatalog | 0 | 0 | 0 | PASS |
| cold_switch_160 | sweepQuietBotChats | 0 | 0 | 0 | PASS |
| cold_switch_160 | commandsList | 0 | 0 | 0 | PASS |
| cold_switch_160 | skillsList | 0 | 0 | 0 | PASS |
| cold_switch_160 | sessionFollowRttMs | 217 | 70 | +147 | OVER BUDGET |
| warm_switch_30 | paintedMs | 106.5 | 50 | +56.5 | OVER BUDGET |
| warm_switch_30 | recalcStyleMs | 37.5 | 8 | +29.5 | OVER BUDGET |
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
| warm_switch_160 | paintedMs | 1127.4 | 50 | +1077.4 | OVER BUDGET |
| warm_switch_160 | recalcStyleMs | 1808.8 | 8 | +1800.8 | OVER BUDGET |
| warm_switch_160 | longTaskCount | 5 | 0 | +5 | OVER BUDGET |
| warm_switch_160 | findNextMatchSyncMs | 0 | 0 | 0 | PASS |
| warm_switch_160 | dshRemoteMachines | 0 | 0 | 0 | PASS |
| warm_switch_160 | dshRemoteStatus | 0 | 0 | 0 | PASS |
| warm_switch_160 | dshAcpCatalog | 0 | 0 | 0 | PASS |
| warm_switch_160 | sweepQuietBotChats | 0 | 0 | 0 | PASS |
| warm_switch_160 | commandsList | 0 | 0 | 0 | PASS |
| warm_switch_160 | skillsList | 0 | 0 | 0 | PASS |
| warm_switch_160 | wsOpenCount | 0 | 0 | 0 | PASS |
| warm_switch_160 | wsCancelCount | 0 | 0 | 0 | PASS |
| new_session_reuse_blank | paintedMs | 1065.6 | 67 | +998.6 | OVER BUDGET |
| new_session_reuse_blank | longTaskCount | 3 | 0 | +3 | OVER BUDGET |
| new_session_reuse_blank | findNextMatchSyncMs | 0 | 0 | 0 | PASS |
| new_session_reuse_blank | dshRemoteMachines | 0 | 0 | 0 | PASS |
| new_session_reuse_blank | dshRemoteStatus | 0 | 0 | 0 | PASS |
| new_session_reuse_blank | dshAcpCatalog | 0 | 0 | 0 | PASS |
| new_session_reuse_blank | sweepQuietBotChats | 0 | 0 | 0 | PASS |
| new_session_reuse_blank | commandsList | 0 | 0 | 0 | PASS |
| new_session_reuse_blank | skillsList | 0 | 0 | 0 | PASS |
| new_session_reuse_blank | wsOpenCount | 0 | 0 | 0 | PASS |
| new_session_reuse_blank | wsCancelCount | 0 | 0 | 0 | PASS |
| warm_thrash_10 | p95PaintedMs | 178.3 | 50 | +128.3 | OVER BUDGET |
| warm_thrash_10 | domGrowthPct | 37.93 | 5 | +32.93 | OVER BUDGET |
| warm_thrash_10 | listenerGrowthPct | 50.47 | 5 | +45.47 | OVER BUDGET |
| warm_thrash_10 | longTaskCount | 10 | 0 | +10 | OVER BUDGET |
| warm_thrash_10 | findNextMatchSyncMs | 0 | 0 | 0 | PASS |
