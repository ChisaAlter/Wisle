# Desktop 80-Session Switch Perf (win32/x64)

- Revision: `cc518659c4f` | MeasuredAt: `2026-12-18T02:38:42.364Z`
- Seeded: **80** V4 Zstd sessions (perf-giant-160 events=1561) | Mode: `gate` | Budget profile: `final`

## 1. Timing, Rendering & Main-Thread Hotspots

| Scenario | T_ack (ms) | T_content (ms) | paintedMs | LongTasks (n / ms) | RecalcStyle (n / ms) | findNextMatchSync (ms) | Nodes (Δ) |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| cold_switch_4 | 193.6 | 198.5 | 240.5 | 1 / 82 | 25 / 106.3 | 0 | 4263 (+1094) |
| cold_switch_30 | 121.1 | 122.4 | 146.1 | 0 / 0 | 14 / 29.6 | 0 | 4728 (+465) |
| cold_switch_80 | 113.7 | 115.2 | 138.9 | 0 / 0 | 13 / 22.9 | 0 | 5488 (+760) |
| cold_switch_160 | 104.8 | 105.9 | 126.8 | 0 / 0 | 13 / 19.5 | 0 | 6248 (+760) |
| warm_switch_30 | 34.9 | 35.6 | 65 | 0 / 0 | 6 / 9.3 | 0 | 6250 (+2) |
| warm_switch_160 | 31.9 | 33.8 | 61.3 | 0 / 0 | 6 / 8.7 | 0 | 6252 (+2) |
| new_session_reuse_blank | 69.2 | 69.8 | 109.2 | 0 / 0 | 21 / 23.3 | 0 | 6330 (+78) |

## 2. Exact Network & WebSocket Counts

| Scenario | /remote/machines | /remote/status | /acp/catalog | sweepQuiet | commands/list | skills/list | follow/readOpen RTT (ms) | ensureBlank (n / ms) | WS open / cancel |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| cold_switch_4 | 0 | 0 | 0 | 0 | 0 | 0 | 39 | 0 / n/a | 1 / 0 |
| cold_switch_30 | 0 | 0 | 0 | 0 | 0 | 0 | 37.1 | 0 / n/a | 1 / 0 |
| cold_switch_80 | 0 | 0 | 0 | 0 | 0 | 0 | 29.8 | 0 / n/a | 1 / 0 |
| cold_switch_160 | 0 | 0 | 0 | 0 | 0 | 0 | 36.7 | 0 / n/a | 1 / 0 |
| warm_switch_30 | 0 | 0 | 0 | 0 | 0 | 0 | n/a | 0 / n/a | 0 / 0 |
| warm_switch_160 | 0 | 0 | 0 | 0 | 0 | 0 | n/a | 0 / n/a | 0 / 0 |
| new_session_reuse_blank | 0 | 0 | 0 | 0 | 0 | 0 | n/a | 0 / n/a | 0 / 0 |

## 2.5 End-to-End navigationId Read Trace Breakdown

| Scenario | Endpoint | Source | stat (ms) | read (ms) | decode (ms) | prepare (ms) | proj (ms) | page (ms) | hostTotal (ms) | host->rendererQueue (ms) | clientRtt (ms) | payload (KiB) |
| --- | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| cold_switch_4 | session/readOpen | read-model | 1.07 | 0 | 0 | 0 | 0.07 | 1.18 | 2.81 | 28 | 42.4 | 11 |
| cold_switch_30 | session/readOpen | read-model | 0.89 | 0.44 | 2.47 | 0 | 0.07 | 0.36 | 5.3 | 23 | 34 | 20.9 |
| cold_switch_80 | session/readOpen | read-model | 1.02 | 0.4 | 1.6 | 0 | 0.16 | 0.4 | 4.36 | 15 | 25 | 21 |
| cold_switch_160 | session/readOpen | read-model | 1.55 | 0.89 | 1.43 | 0 | 0.06 | 0.29 | 5.08 | 17 | 26.7 | 21.3 |
| new_session_reuse_blank | session/ensureBlank | live | 0 | 0.03 | 0 | 0 | 0.77 | 0.09 | 1.06 | 3 | 13.1 | 0.3 |

## 3. Warm Thrash x10 Growth Slope

| Metric | Value |
| --- | ---: |
| p50 / p95 / max paintedMs | 62.2 / 76 / 76 |
| DOM growth (%) / slope (nodes/switch) | -11.28% / -94.47 |
| Listeners growth (%) / slope (per switch) | -8.62% / -8.35 |
| Total LongTasks / findNextMatchSync (ms) | 0 / 0 |

## 4. Budget Diff Check

| Scenario | Metric | Observed | Budget | Delta | Status |
| --- | --- | ---: | ---: | ---: | --- |
| cold_switch_4 | paintedMs | 240.5 | 150 | +90.5 | OVER BUDGET |
| cold_switch_4 | longTaskCount | 1 | 0 | +1 | OVER BUDGET |
| cold_switch_4 | findNextMatchSyncMs | 0 | 0 | 0 | PASS |
| cold_switch_4 | dshRemoteMachines | 0 | 0 | 0 | PASS |
| cold_switch_4 | dshRemoteStatus | 0 | 0 | 0 | PASS |
| cold_switch_4 | dshAcpCatalog | 0 | 0 | 0 | PASS |
| cold_switch_4 | sweepQuietBotChats | 0 | 0 | 0 | PASS |
| cold_switch_4 | commandsList | 0 | 0 | 0 | PASS |
| cold_switch_4 | skillsList | 0 | 0 | 0 | PASS |
| cold_switch_4 | sessionFollowRttMs | 39 | 70 | -31 | PASS |
| cold_switch_30 | paintedMs | 146.1 | 150 | -3.9 | PASS |
| cold_switch_30 | longTaskCount | 0 | 0 | 0 | PASS |
| cold_switch_30 | findNextMatchSyncMs | 0 | 0 | 0 | PASS |
| cold_switch_30 | dshRemoteMachines | 0 | 0 | 0 | PASS |
| cold_switch_30 | dshRemoteStatus | 0 | 0 | 0 | PASS |
| cold_switch_30 | dshAcpCatalog | 0 | 0 | 0 | PASS |
| cold_switch_30 | sweepQuietBotChats | 0 | 0 | 0 | PASS |
| cold_switch_30 | commandsList | 0 | 0 | 0 | PASS |
| cold_switch_30 | skillsList | 0 | 0 | 0 | PASS |
| cold_switch_30 | sessionFollowRttMs | 37.1 | 70 | -32.9 | PASS |
| cold_switch_80 | paintedMs | 138.9 | 150 | -11.1 | PASS |
| cold_switch_80 | longTaskCount | 0 | 0 | 0 | PASS |
| cold_switch_80 | findNextMatchSyncMs | 0 | 0 | 0 | PASS |
| cold_switch_80 | dshRemoteMachines | 0 | 0 | 0 | PASS |
| cold_switch_80 | dshRemoteStatus | 0 | 0 | 0 | PASS |
| cold_switch_80 | dshAcpCatalog | 0 | 0 | 0 | PASS |
| cold_switch_80 | sweepQuietBotChats | 0 | 0 | 0 | PASS |
| cold_switch_80 | commandsList | 0 | 0 | 0 | PASS |
| cold_switch_80 | skillsList | 0 | 0 | 0 | PASS |
| cold_switch_80 | sessionFollowRttMs | 29.8 | 70 | -40.2 | PASS |
| cold_switch_160 | paintedMs | 126.8 | 150 | -23.2 | PASS |
| cold_switch_160 | longTaskCount | 0 | 0 | 0 | PASS |
| cold_switch_160 | findNextMatchSyncMs | 0 | 0 | 0 | PASS |
| cold_switch_160 | dshRemoteMachines | 0 | 0 | 0 | PASS |
| cold_switch_160 | dshRemoteStatus | 0 | 0 | 0 | PASS |
| cold_switch_160 | dshAcpCatalog | 0 | 0 | 0 | PASS |
| cold_switch_160 | sweepQuietBotChats | 0 | 0 | 0 | PASS |
| cold_switch_160 | commandsList | 0 | 0 | 0 | PASS |
| cold_switch_160 | skillsList | 0 | 0 | 0 | PASS |
| cold_switch_160 | sessionFollowRttMs | 36.7 | 70 | -33.3 | PASS |
| warm_switch_30 | paintedMs | 65 | 50 | +15 | OVER BUDGET |
| warm_switch_30 | recalcStyleMs | 9.3 | 8 | +1.3 | OVER BUDGET |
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
| warm_switch_160 | paintedMs | 61.3 | 50 | +11.3 | OVER BUDGET |
| warm_switch_160 | recalcStyleMs | 8.7 | 8 | +0.7 | OVER BUDGET |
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
| new_session_reuse_blank | paintedMs | 109.2 | 67 | +42.2 | OVER BUDGET |
| new_session_reuse_blank | longTaskCount | 0 | 0 | 0 | PASS |
| new_session_reuse_blank | findNextMatchSyncMs | 0 | 0 | 0 | PASS |
| new_session_reuse_blank | dshRemoteMachines | 0 | 0 | 0 | PASS |
| new_session_reuse_blank | dshRemoteStatus | 0 | 0 | 0 | PASS |
| new_session_reuse_blank | dshAcpCatalog | 0 | 0 | 0 | PASS |
| new_session_reuse_blank | sweepQuietBotChats | 0 | 0 | 0 | PASS |
| new_session_reuse_blank | commandsList | 0 | 0 | 0 | PASS |
| new_session_reuse_blank | skillsList | 0 | 0 | 0 | PASS |
| new_session_reuse_blank | wsOpenCount | 0 | 0 | 0 | PASS |
| new_session_reuse_blank | wsCancelCount | 0 | 0 | 0 | PASS |
| warm_thrash_10 | p95PaintedMs | 76 | 50 | +26 | OVER BUDGET |
| warm_thrash_10 | domGrowthPct | -11.28 | 5 | -16.28 | PASS |
| warm_thrash_10 | listenerGrowthPct | -8.62 | 5 | -13.62 | PASS |
| warm_thrash_10 | longTaskCount | 0 | 0 | 0 | PASS |
| warm_thrash_10 | findNextMatchSyncMs | 0 | 0 | 0 | PASS |
