# Desktop 80-Session Switch Perf (win32/x64)

- Revision: `cc518659c4f` | MeasuredAt: `2026-12-18T00:03:57.226Z`
- Seeded: **80** V4 Zstd sessions (perf-giant-160 events=1561) | Mode: `gate` | Budget profile: `final`

## 1. Timing, Rendering & Main-Thread Hotspots

| Scenario | T_ack (ms) | T_content (ms) | paintedMs | LongTasks (n / ms) | RecalcStyle (n / ms) | findNextMatchSync (ms) | Nodes (Δ) |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| cold_switch_4 | 108.1 | 344.7 | 487.4 | 3 / 404 | 32 / 69.6 | 0 | 3909 (+1007) |
| cold_switch_30 | 67.8 | 247.1 | 324.6 | 2 / 222 | 21 / 64.5 | 0 | 5029 (+1120) |
| cold_switch_80 | 56.9 | 217.9 | 314.1 | 2 / 193 | 24 / 71 | 0 | 6162 (+1133) |
| cold_switch_160 | 55.1 | 190.3 | 281 | 2 / 168 | 21 / 63.8 | 0 | 7295 (+1133) |
| warm_switch_30 | 55 | 77.5 | 99.7 | 1 / 78 | 35 / 47.6 | 0 | 7914 (+619) |
| warm_switch_160 | 87.2 | 88.3 | 117.8 | 1 / 89 | 28 / 58.2 | 0 | 8948 (+1034) |
| new_session_reuse_blank | 84.4 | 105.6 | 126.6 | 1 / 89 | 30 / 49.7 | 0 | 9117 (+169) |

## 2. Exact Network & WebSocket Counts

| Scenario | /remote/machines | /remote/status | /acp/catalog | sweepQuiet | commands/list | skills/list | follow/readOpen RTT (ms) | ensureBlank (n / ms) | WS open / cancel |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| cold_switch_4 | 0 | 0 | 0 | 0 | 0 | 0 | 193.5 | 0 / n/a | 1 / 0 |
| cold_switch_30 | 0 | 0 | 0 | 0 | 0 | 0 | 167.2 | 0 / n/a | 1 / 0 |
| cold_switch_80 | 0 | 0 | 0 | 0 | 0 | 0 | 148.6 | 0 / n/a | 1 / 0 |
| cold_switch_160 | 0 | 0 | 0 | 0 | 0 | 0 | 123.7 | 0 / n/a | 1 / 0 |
| warm_switch_30 | 0 | 0 | 0 | 0 | 0 | 0 | n/a | 0 / n/a | 0 / 0 |
| warm_switch_160 | 0 | 0 | 0 | 0 | 0 | 0 | n/a | 0 / n/a | 0 / 0 |
| new_session_reuse_blank | 0 | 0 | 0 | 0 | 0 | 0 | n/a | 0 / n/a | 0 / 0 |

## 2.5 End-to-End navigationId Read Trace Breakdown

| Scenario | Endpoint | Source | stat (ms) | read (ms) | decode (ms) | prepare (ms) | proj (ms) | page (ms) | hostTotal (ms) | host->rendererQueue (ms) | clientRtt (ms) | payload (KiB) |
| --- | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| cold_switch_4 | session/readOpen | read-model | 0.79 | 0 | 0 | 0 | 0.06 | 1.01 | 2.46 | 157 | 171.5 | 11 |
| cold_switch_30 | session/readOpen | read-model | 0.91 | 0.55 | 2.36 | 0 | 0.11 | 0.46 | 5.62 | 99 | 115.9 | 20.9 |
| cold_switch_80 | session/readOpen | read-model | 1.04 | 0.48 | 1.94 | 0 | 0.07 | 0.35 | 4.55 | 84 | 98.9 | 21 |
| cold_switch_160 | session/readOpen | read-model | 1.13 | 0.47 | 1.28 | 0 | 0.05 | 0.3 | 4.63 | 82 | 97.1 | 21.3 |
| new_session_reuse_blank | session/ensureBlank | live | 0 | 0.08 | 0 | 0 | 1.57 | 0.15 | 2.4 | 5 | 15.2 | 0.3 |

## 3. Warm Thrash x10 Growth Slope

| Metric | Value |
| --- | ---: |
| p50 / p95 / max paintedMs | 115.2 / 149.4 / 149.4 |
| DOM growth (%) / slope (nodes/switch) | 70.77% / 832.79 |
| Listeners growth (%) / slope (per switch) | 75.96% / 199.97 |
| Total LongTasks / findNextMatchSync (ms) | 10 / 0 |

## 4. Budget Diff Check

| Scenario | Metric | Observed | Budget | Delta | Status |
| --- | --- | ---: | ---: | ---: | --- |
| cold_switch_4 | paintedMs | 487.4 | 150 | +337.4 | OVER BUDGET |
| cold_switch_4 | longTaskCount | 3 | 0 | +3 | OVER BUDGET |
| cold_switch_4 | findNextMatchSyncMs | 0 | 0 | 0 | PASS |
| cold_switch_4 | dshRemoteMachines | 0 | 0 | 0 | PASS |
| cold_switch_4 | dshRemoteStatus | 0 | 0 | 0 | PASS |
| cold_switch_4 | dshAcpCatalog | 0 | 0 | 0 | PASS |
| cold_switch_4 | sweepQuietBotChats | 0 | 0 | 0 | PASS |
| cold_switch_4 | commandsList | 0 | 0 | 0 | PASS |
| cold_switch_4 | skillsList | 0 | 0 | 0 | PASS |
| cold_switch_4 | sessionFollowRttMs | 193.5 | 70 | +123.5 | OVER BUDGET |
| cold_switch_30 | paintedMs | 324.6 | 150 | +174.6 | OVER BUDGET |
| cold_switch_30 | longTaskCount | 2 | 0 | +2 | OVER BUDGET |
| cold_switch_30 | findNextMatchSyncMs | 0 | 0 | 0 | PASS |
| cold_switch_30 | dshRemoteMachines | 0 | 0 | 0 | PASS |
| cold_switch_30 | dshRemoteStatus | 0 | 0 | 0 | PASS |
| cold_switch_30 | dshAcpCatalog | 0 | 0 | 0 | PASS |
| cold_switch_30 | sweepQuietBotChats | 0 | 0 | 0 | PASS |
| cold_switch_30 | commandsList | 0 | 0 | 0 | PASS |
| cold_switch_30 | skillsList | 0 | 0 | 0 | PASS |
| cold_switch_30 | sessionFollowRttMs | 167.2 | 70 | +97.2 | OVER BUDGET |
| cold_switch_80 | paintedMs | 314.1 | 150 | +164.1 | OVER BUDGET |
| cold_switch_80 | longTaskCount | 2 | 0 | +2 | OVER BUDGET |
| cold_switch_80 | findNextMatchSyncMs | 0 | 0 | 0 | PASS |
| cold_switch_80 | dshRemoteMachines | 0 | 0 | 0 | PASS |
| cold_switch_80 | dshRemoteStatus | 0 | 0 | 0 | PASS |
| cold_switch_80 | dshAcpCatalog | 0 | 0 | 0 | PASS |
| cold_switch_80 | sweepQuietBotChats | 0 | 0 | 0 | PASS |
| cold_switch_80 | commandsList | 0 | 0 | 0 | PASS |
| cold_switch_80 | skillsList | 0 | 0 | 0 | PASS |
| cold_switch_80 | sessionFollowRttMs | 148.6 | 70 | +78.6 | OVER BUDGET |
| cold_switch_160 | paintedMs | 281 | 150 | +131 | OVER BUDGET |
| cold_switch_160 | longTaskCount | 2 | 0 | +2 | OVER BUDGET |
| cold_switch_160 | findNextMatchSyncMs | 0 | 0 | 0 | PASS |
| cold_switch_160 | dshRemoteMachines | 0 | 0 | 0 | PASS |
| cold_switch_160 | dshRemoteStatus | 0 | 0 | 0 | PASS |
| cold_switch_160 | dshAcpCatalog | 0 | 0 | 0 | PASS |
| cold_switch_160 | sweepQuietBotChats | 0 | 0 | 0 | PASS |
| cold_switch_160 | commandsList | 0 | 0 | 0 | PASS |
| cold_switch_160 | skillsList | 0 | 0 | 0 | PASS |
| cold_switch_160 | sessionFollowRttMs | 123.7 | 70 | +53.7 | OVER BUDGET |
| warm_switch_30 | paintedMs | 99.7 | 50 | +49.7 | OVER BUDGET |
| warm_switch_30 | recalcStyleMs | 47.6 | 8 | +39.6 | OVER BUDGET |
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
| warm_switch_160 | paintedMs | 117.8 | 50 | +67.8 | OVER BUDGET |
| warm_switch_160 | recalcStyleMs | 58.2 | 8 | +50.2 | OVER BUDGET |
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
| new_session_reuse_blank | paintedMs | 126.6 | 67 | +59.6 | OVER BUDGET |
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
| warm_thrash_10 | p95PaintedMs | 149.4 | 50 | +99.4 | OVER BUDGET |
| warm_thrash_10 | domGrowthPct | 70.77 | 5 | +65.77 | OVER BUDGET |
| warm_thrash_10 | listenerGrowthPct | 75.96 | 5 | +70.96 | OVER BUDGET |
| warm_thrash_10 | longTaskCount | 10 | 0 | +10 | OVER BUDGET |
| warm_thrash_10 | findNextMatchSyncMs | 0 | 0 | 0 | PASS |
