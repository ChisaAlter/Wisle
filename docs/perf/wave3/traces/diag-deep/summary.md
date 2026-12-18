# Desktop 80-Session Switch Perf (win32/x64)

- Revision: `cc518659c4f` | MeasuredAt: `2026-12-18T00:18:13.041Z`
- Seeded: **80** V4 Zstd sessions (perf-giant-160 events=1561) | Mode: `report-only` | Budget profile: `final`

## 1. Timing, Rendering & Main-Thread Hotspots

| Scenario | T_ack (ms) | T_content (ms) | paintedMs | LongTasks (n / ms) | RecalcStyle (n / ms) | findNextMatchSync (ms) | Nodes (Δ) |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| cold_switch_4 | 90.5 | 322.6 | 450 | 3 / 378 | 32 / 68.9 | 0 | 3564 (+462) |
| cold_switch_30 | 50.3 | 211.8 | 277.2 | 2 / 189 | 21 / 54.4 | 0 | 4684 (+1120) |
| cold_switch_80 | 47.6 | 191.8 | 263.6 | 2 / 170 | 21 / 58.5 | 0 | 5817 (+1133) |
| cold_switch_160 | 761 | 1127.4 | 1650.8 | 4 / 1984 | 21 / 76.5 | 0 | 4450 (-1367) |
| warm_switch_30 | 60.7 | 84.6 | 104.9 | 1 / 85 | 26 / 36.6 | 0 | 5069 (+619) |
| warm_switch_160 | 525.4 | 526.8 | 668.8 | 3 / 1077 | 20 / 77.1 | 0 | 7077 (+2008) |
| new_session_reuse_blank | 611.7 | 644.6 | 663.6 | 1 / 632 | 27 / 47.6 | 0 | 4732 (+291) |

## 2. Exact Network & WebSocket Counts

| Scenario | /remote/machines | /remote/status | /acp/catalog | sweepQuiet | commands/list | skills/list | follow/readOpen RTT (ms) | ensureBlank (n / ms) | WS open / cancel |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| cold_switch_4 | 0 | 0 | 0 | 0 | 0 | 0 | 190.7 | 0 / n/a | 1 / 0 |
| cold_switch_30 | 0 | 0 | 0 | 0 | 0 | 0 | 144.3 | 0 / n/a | 1 / 0 |
| cold_switch_80 | 0 | 0 | 0 | 0 | 0 | 0 | 129.7 | 0 / n/a | 1 / 0 |
| cold_switch_160 | 0 | 0 | 0 | 0 | 0 | 0 | 341.8 | 0 / n/a | 1 / 0 |
| warm_switch_30 | 0 | 0 | 0 | 0 | 0 | 0 | n/a | 0 / n/a | 0 / 0 |
| warm_switch_160 | 0 | 0 | 0 | 0 | 0 | 0 | n/a | 0 / n/a | 0 / 0 |
| new_session_reuse_blank | 0 | 0 | 0 | 0 | 0 | 0 | n/a | 0 / n/a | 0 / 0 |

## 2.5 End-to-End navigationId Read Trace Breakdown

| Scenario | Endpoint | Source | stat (ms) | read (ms) | decode (ms) | prepare (ms) | proj (ms) | page (ms) | hostTotal (ms) | host->rendererQueue (ms) | clientRtt (ms) | payload (KiB) |
| --- | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| cold_switch_4 | session/readOpen | read-model | 0.97 | 0 | 0 | 0 | 0.07 | 1.07 | 2.93 | 138 | 153 | 11 |
| cold_switch_30 | session/readOpen | read-model | 0.84 | 0.4 | 1.38 | 0 | 0.05 | 0.34 | 3.8 | 83 | 95.3 | 20.9 |
| cold_switch_80 | session/readOpen | read-model | 1.14 | 0.49 | 1.31 | 0 | 0.06 | 0.36 | 3.89 | 77 | 89.3 | 21 |
| cold_switch_160 | session/readOpen | read-model | 1.18 | 0.56 | 1.66 | 0 | 0.1 | 0.68 | 5.52 | 811 | 829.6 | 21.3 |
| new_session_reuse_blank | session/ensureBlank | live | 0 | 0.03 | 0 | 0 | 0.37 | 0.05 | 0.54 | 5 | 11.4 | 0.3 |

## 3. Warm Thrash x10 Growth Slope

| Metric | Value |
| --- | ---: |
| p50 / p95 / max paintedMs | 135.6 / 1626.9 / 1626.9 |
| DOM growth (%) / slope (nodes/switch) | 61.01% / 111.27 |
| Listeners growth (%) / slope (per switch) | 83.1% / 42.32 |
| Total LongTasks / findNextMatchSync (ms) | 14 / 0 |

## 4. Budget Diff Check

| Scenario | Metric | Observed | Budget | Delta | Status |
| --- | --- | ---: | ---: | ---: | --- |
| cold_switch_4 | paintedMs | 450 | 150 | +300 | OVER BUDGET |
| cold_switch_4 | longTaskCount | 3 | 0 | +3 | OVER BUDGET |
| cold_switch_4 | findNextMatchSyncMs | 0 | 0 | 0 | PASS |
| cold_switch_4 | dshRemoteMachines | 0 | 0 | 0 | PASS |
| cold_switch_4 | dshRemoteStatus | 0 | 0 | 0 | PASS |
| cold_switch_4 | dshAcpCatalog | 0 | 0 | 0 | PASS |
| cold_switch_4 | sweepQuietBotChats | 0 | 0 | 0 | PASS |
| cold_switch_4 | commandsList | 0 | 0 | 0 | PASS |
| cold_switch_4 | skillsList | 0 | 0 | 0 | PASS |
| cold_switch_4 | sessionFollowRttMs | 190.7 | 70 | +120.7 | OVER BUDGET |
| cold_switch_30 | paintedMs | 277.2 | 150 | +127.2 | OVER BUDGET |
| cold_switch_30 | longTaskCount | 2 | 0 | +2 | OVER BUDGET |
| cold_switch_30 | findNextMatchSyncMs | 0 | 0 | 0 | PASS |
| cold_switch_30 | dshRemoteMachines | 0 | 0 | 0 | PASS |
| cold_switch_30 | dshRemoteStatus | 0 | 0 | 0 | PASS |
| cold_switch_30 | dshAcpCatalog | 0 | 0 | 0 | PASS |
| cold_switch_30 | sweepQuietBotChats | 0 | 0 | 0 | PASS |
| cold_switch_30 | commandsList | 0 | 0 | 0 | PASS |
| cold_switch_30 | skillsList | 0 | 0 | 0 | PASS |
| cold_switch_30 | sessionFollowRttMs | 144.3 | 70 | +74.3 | OVER BUDGET |
| cold_switch_80 | paintedMs | 263.6 | 150 | +113.6 | OVER BUDGET |
| cold_switch_80 | longTaskCount | 2 | 0 | +2 | OVER BUDGET |
| cold_switch_80 | findNextMatchSyncMs | 0 | 0 | 0 | PASS |
| cold_switch_80 | dshRemoteMachines | 0 | 0 | 0 | PASS |
| cold_switch_80 | dshRemoteStatus | 0 | 0 | 0 | PASS |
| cold_switch_80 | dshAcpCatalog | 0 | 0 | 0 | PASS |
| cold_switch_80 | sweepQuietBotChats | 0 | 0 | 0 | PASS |
| cold_switch_80 | commandsList | 0 | 0 | 0 | PASS |
| cold_switch_80 | skillsList | 0 | 0 | 0 | PASS |
| cold_switch_80 | sessionFollowRttMs | 129.7 | 70 | +59.7 | OVER BUDGET |
| cold_switch_160 | paintedMs | 1650.8 | 150 | +1500.8 | OVER BUDGET |
| cold_switch_160 | longTaskCount | 4 | 0 | +4 | OVER BUDGET |
| cold_switch_160 | findNextMatchSyncMs | 0 | 0 | 0 | PASS |
| cold_switch_160 | dshRemoteMachines | 0 | 0 | 0 | PASS |
| cold_switch_160 | dshRemoteStatus | 0 | 0 | 0 | PASS |
| cold_switch_160 | dshAcpCatalog | 0 | 0 | 0 | PASS |
| cold_switch_160 | sweepQuietBotChats | 0 | 0 | 0 | PASS |
| cold_switch_160 | commandsList | 0 | 0 | 0 | PASS |
| cold_switch_160 | skillsList | 0 | 0 | 0 | PASS |
| cold_switch_160 | sessionFollowRttMs | 341.8 | 70 | +271.8 | OVER BUDGET |
| warm_switch_30 | paintedMs | 104.9 | 50 | +54.9 | OVER BUDGET |
| warm_switch_30 | recalcStyleMs | 36.6 | 8 | +28.6 | OVER BUDGET |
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
| warm_switch_160 | paintedMs | 668.8 | 50 | +618.8 | OVER BUDGET |
| warm_switch_160 | recalcStyleMs | 77.1 | 8 | +69.1 | OVER BUDGET |
| warm_switch_160 | longTaskCount | 3 | 0 | +3 | OVER BUDGET |
| warm_switch_160 | findNextMatchSyncMs | 0 | 0 | 0 | PASS |
| warm_switch_160 | dshRemoteMachines | 0 | 0 | 0 | PASS |
| warm_switch_160 | dshRemoteStatus | 0 | 0 | 0 | PASS |
| warm_switch_160 | dshAcpCatalog | 0 | 0 | 0 | PASS |
| warm_switch_160 | sweepQuietBotChats | 0 | 0 | 0 | PASS |
| warm_switch_160 | commandsList | 0 | 0 | 0 | PASS |
| warm_switch_160 | skillsList | 0 | 0 | 0 | PASS |
| warm_switch_160 | wsOpenCount | 0 | 0 | 0 | PASS |
| warm_switch_160 | wsCancelCount | 0 | 0 | 0 | PASS |
| new_session_reuse_blank | paintedMs | 663.6 | 67 | +596.6 | OVER BUDGET |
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
| warm_thrash_10 | p95PaintedMs | 1626.9 | 50 | +1576.9 | OVER BUDGET |
| warm_thrash_10 | domGrowthPct | 61.01 | 5 | +56.01 | OVER BUDGET |
| warm_thrash_10 | listenerGrowthPct | 83.1 | 5 | +78.1 | OVER BUDGET |
| warm_thrash_10 | longTaskCount | 14 | 0 | +14 | OVER BUDGET |
| warm_thrash_10 | findNextMatchSyncMs | 0 | 0 | 0 | PASS |
