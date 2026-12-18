# Desktop 80-Session Switch Perf (win32/x64)

- Revision: `cc518659c4f` | MeasuredAt: `2026-12-18T00:10:24.098Z`
- Seeded: **80** V4 Zstd sessions (perf-giant-160 events=1561) | Mode: `report-only` | Budget profile: `final`

## 1. Timing, Rendering & Main-Thread Hotspots

| Scenario | T_ack (ms) | T_content (ms) | paintedMs | LongTasks (n / ms) | RecalcStyle (n / ms) | findNextMatchSync (ms) | Nodes (Δ) |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| cold_switch_4 | 97.9 | 330 | 460 | 3 / 386 | 32 / 63.5 | 0 | 3909 (+1007) |
| cold_switch_30 | 56.7 | 239.1 | 311.9 | 2 / 219 | 21 / 60.2 | 0 | 5029 (+1120) |
| cold_switch_80 | 49.6 | 193.4 | 266.2 | 2 / 172 | 23 / 54.7 | 0 | 6162 (+1133) |
| cold_switch_160 | 53.8 | 197.6 | 271.7 | 2 / 171 | 20 / 62.5 | 0 | 7295 (+1133) |
| warm_switch_30 | 57.5 | 84.3 | 106.6 | 1 / 86 | 32 / 43.2 | 0 | 7914 (+619) |
| warm_switch_160 | 86.5 | 87.7 | 124.1 | 1 / 88 | 28 / 60.7 | 0 | 8948 (+1034) |
| new_session_reuse_blank | 90.9 | 117.4 | 144.9 | 1 / 99 | 26 / 48 | 0 | 9117 (+169) |

## 2. Exact Network & WebSocket Counts

| Scenario | /remote/machines | /remote/status | /acp/catalog | sweepQuiet | commands/list | skills/list | follow/readOpen RTT (ms) | ensureBlank (n / ms) | WS open / cancel |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| cold_switch_4 | 0 | 0 | 0 | 0 | 0 | 0 | 195 | 0 / n/a | 1 / 0 |
| cold_switch_30 | 0 | 0 | 0 | 0 | 0 | 0 | 164.4 | 0 / n/a | 1 / 0 |
| cold_switch_80 | 0 | 0 | 0 | 0 | 0 | 0 | 132.9 | 0 / n/a | 1 / 0 |
| cold_switch_160 | 0 | 0 | 0 | 0 | 0 | 0 | 129.9 | 0 / n/a | 1 / 0 |
| warm_switch_30 | 0 | 0 | 0 | 0 | 0 | 0 | n/a | 0 / n/a | 0 / 0 |
| warm_switch_160 | 0 | 0 | 0 | 0 | 0 | 0 | n/a | 0 / n/a | 0 / 0 |
| new_session_reuse_blank | 0 | 0 | 0 | 0 | 0 | 0 | n/a | 0 / n/a | 0 / 0 |

## 2.5 End-to-End navigationId Read Trace Breakdown

| Scenario | Endpoint | Source | stat (ms) | read (ms) | decode (ms) | prepare (ms) | proj (ms) | page (ms) | hostTotal (ms) | host->rendererQueue (ms) | clientRtt (ms) | payload (KiB) |
| --- | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| cold_switch_4 | session/readOpen | read-model | 3.13 | 0 | 0 | 0 | 0.06 | 0.96 | 4.71 | 138 | 156.5 | 11 |
| cold_switch_30 | session/readOpen | read-model | 0.95 | 0.5 | 1.38 | 0 | 0.04 | 0.22 | 4.75 | 83 | 101.2 | 20.9 |
| cold_switch_80 | session/readOpen | read-model | 1.5 | 0.51 | 1.44 | 0 | 0.05 | 0.37 | 4.57 | 77 | 90.3 | 21 |
| cold_switch_160 | session/readOpen | read-model | 0.96 | 0.56 | 1.81 | 0 | 0.06 | 0.39 | 4.43 | 90 | 103.5 | 21.3 |
| new_session_reuse_blank | session/ensureBlank | live | 0 | 0.05 | 0 | 0 | 0.94 | 0.21 | 1.34 | 5 | 17 | 0.3 |

## 3. Warm Thrash x10 Growth Slope

| Metric | Value |
| --- | ---: |
| p50 / p95 / max paintedMs | 127.5 / 202 / 202 |
| DOM growth (%) / slope (nodes/switch) | 70.77% / 832.79 |
| Listeners growth (%) / slope (per switch) | 75.96% / 199.97 |
| Total LongTasks / findNextMatchSync (ms) | 10 / 0 |

## 4. Budget Diff Check

| Scenario | Metric | Observed | Budget | Delta | Status |
| --- | --- | ---: | ---: | ---: | --- |
| cold_switch_4 | paintedMs | 460 | 150 | +310 | OVER BUDGET |
| cold_switch_4 | longTaskCount | 3 | 0 | +3 | OVER BUDGET |
| cold_switch_4 | findNextMatchSyncMs | 0 | 0 | 0 | PASS |
| cold_switch_4 | dshRemoteMachines | 0 | 0 | 0 | PASS |
| cold_switch_4 | dshRemoteStatus | 0 | 0 | 0 | PASS |
| cold_switch_4 | dshAcpCatalog | 0 | 0 | 0 | PASS |
| cold_switch_4 | sweepQuietBotChats | 0 | 0 | 0 | PASS |
| cold_switch_4 | commandsList | 0 | 0 | 0 | PASS |
| cold_switch_4 | skillsList | 0 | 0 | 0 | PASS |
| cold_switch_4 | sessionFollowRttMs | 195 | 70 | +125 | OVER BUDGET |
| cold_switch_30 | paintedMs | 311.9 | 150 | +161.9 | OVER BUDGET |
| cold_switch_30 | longTaskCount | 2 | 0 | +2 | OVER BUDGET |
| cold_switch_30 | findNextMatchSyncMs | 0 | 0 | 0 | PASS |
| cold_switch_30 | dshRemoteMachines | 0 | 0 | 0 | PASS |
| cold_switch_30 | dshRemoteStatus | 0 | 0 | 0 | PASS |
| cold_switch_30 | dshAcpCatalog | 0 | 0 | 0 | PASS |
| cold_switch_30 | sweepQuietBotChats | 0 | 0 | 0 | PASS |
| cold_switch_30 | commandsList | 0 | 0 | 0 | PASS |
| cold_switch_30 | skillsList | 0 | 0 | 0 | PASS |
| cold_switch_30 | sessionFollowRttMs | 164.4 | 70 | +94.4 | OVER BUDGET |
| cold_switch_80 | paintedMs | 266.2 | 150 | +116.2 | OVER BUDGET |
| cold_switch_80 | longTaskCount | 2 | 0 | +2 | OVER BUDGET |
| cold_switch_80 | findNextMatchSyncMs | 0 | 0 | 0 | PASS |
| cold_switch_80 | dshRemoteMachines | 0 | 0 | 0 | PASS |
| cold_switch_80 | dshRemoteStatus | 0 | 0 | 0 | PASS |
| cold_switch_80 | dshAcpCatalog | 0 | 0 | 0 | PASS |
| cold_switch_80 | sweepQuietBotChats | 0 | 0 | 0 | PASS |
| cold_switch_80 | commandsList | 0 | 0 | 0 | PASS |
| cold_switch_80 | skillsList | 0 | 0 | 0 | PASS |
| cold_switch_80 | sessionFollowRttMs | 132.9 | 70 | +62.9 | OVER BUDGET |
| cold_switch_160 | paintedMs | 271.7 | 150 | +121.7 | OVER BUDGET |
| cold_switch_160 | longTaskCount | 2 | 0 | +2 | OVER BUDGET |
| cold_switch_160 | findNextMatchSyncMs | 0 | 0 | 0 | PASS |
| cold_switch_160 | dshRemoteMachines | 0 | 0 | 0 | PASS |
| cold_switch_160 | dshRemoteStatus | 0 | 0 | 0 | PASS |
| cold_switch_160 | dshAcpCatalog | 0 | 0 | 0 | PASS |
| cold_switch_160 | sweepQuietBotChats | 0 | 0 | 0 | PASS |
| cold_switch_160 | commandsList | 0 | 0 | 0 | PASS |
| cold_switch_160 | skillsList | 0 | 0 | 0 | PASS |
| cold_switch_160 | sessionFollowRttMs | 129.9 | 70 | +59.9 | OVER BUDGET |
| warm_switch_30 | paintedMs | 106.6 | 50 | +56.6 | OVER BUDGET |
| warm_switch_30 | recalcStyleMs | 43.2 | 8 | +35.2 | OVER BUDGET |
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
| warm_switch_160 | paintedMs | 124.1 | 50 | +74.1 | OVER BUDGET |
| warm_switch_160 | recalcStyleMs | 60.7 | 8 | +52.7 | OVER BUDGET |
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
| new_session_reuse_blank | paintedMs | 144.9 | 67 | +77.9 | OVER BUDGET |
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
| warm_thrash_10 | p95PaintedMs | 202 | 50 | +152 | OVER BUDGET |
| warm_thrash_10 | domGrowthPct | 70.77 | 5 | +65.77 | OVER BUDGET |
| warm_thrash_10 | listenerGrowthPct | 75.96 | 5 | +70.96 | OVER BUDGET |
| warm_thrash_10 | longTaskCount | 10 | 0 | +10 | OVER BUDGET |
| warm_thrash_10 | findNextMatchSyncMs | 0 | 0 | 0 | PASS |
