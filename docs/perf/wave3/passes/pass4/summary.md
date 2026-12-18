# Desktop 80-Session Switch Perf (win32/x64)

- Revision: `cc518659c4f` | MeasuredAt: `2026-12-18T02:00:24.157Z`
- Seeded: **80** V4 Zstd sessions (perf-giant-160 events=1561) | Mode: `gate` | Budget profile: `final`

## 1. Timing, Rendering & Main-Thread Hotspots

| Scenario | T_ack (ms) | T_content (ms) | paintedMs | LongTasks (n / ms) | RecalcStyle (n / ms) | findNextMatchSync (ms) | Nodes (Δ) |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| cold_switch_4 | 159.2 | 163.4 | 206.4 | 1 / 75 | 27 / 85.3 | 0 | 4262 (+1078) |
| cold_switch_30 | 114.4 | 115.3 | 162.7 | 0 / 0 | 16 / 38 | 0 | 4727 (+465) |
| cold_switch_80 | 98.9 | 99.8 | 136.4 | 0 / 0 | 17 / 25 | 0 | 5487 (+760) |
| cold_switch_160 | 95.8 | 96.7 | 137.7 | 0 / 0 | 18 / 28.6 | 0 | 6247 (+760) |
| warm_switch_30 | 31.7 | 32.8 | 72.2 | 0 / 0 | 9 / 18.1 | 0 | 6249 (+2) |
| warm_switch_160 | 34.5 | 35.4 | 72.6 | 0 / 0 | 9 / 16.9 | 0 | 6251 (+2) |
| new_session_reuse_blank | 52.6 | 54.1 | 103.2 | 1 / 55 | 22 / 28.1 | 0 | 6329 (+78) |

## 2. Exact Network & WebSocket Counts

| Scenario | /remote/machines | /remote/status | /acp/catalog | sweepQuiet | commands/list | skills/list | follow/readOpen RTT (ms) | ensureBlank (n / ms) | WS open / cancel |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| cold_switch_4 | 0 | 0 | 0 | 0 | 0 | 0 | 30.9 | 0 / n/a | 1 / 0 |
| cold_switch_30 | 0 | 0 | 0 | 0 | 0 | 0 | 34.2 | 0 / n/a | 1 / 0 |
| cold_switch_80 | 0 | 0 | 0 | 0 | 0 | 0 | 27.5 | 0 / n/a | 1 / 0 |
| cold_switch_160 | 0 | 0 | 0 | 0 | 0 | 0 | 33.9 | 0 / n/a | 1 / 0 |
| warm_switch_30 | 0 | 0 | 0 | 0 | 0 | 0 | n/a | 0 / n/a | 0 / 0 |
| warm_switch_160 | 0 | 0 | 0 | 0 | 0 | 0 | n/a | 0 / n/a | 0 / 0 |
| new_session_reuse_blank | 0 | 0 | 0 | 0 | 0 | 0 | 39.7 | 0 / n/a | 1 / 0 |

## 2.5 End-to-End navigationId Read Trace Breakdown

| Scenario | Endpoint | Source | stat (ms) | read (ms) | decode (ms) | prepare (ms) | proj (ms) | page (ms) | hostTotal (ms) | host->rendererQueue (ms) | clientRtt (ms) | payload (KiB) |
| --- | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| cold_switch_4 | session/readOpen | read-model | 0.82 | 0 | 0 | 0 | 0.06 | 1.11 | 2.44 | 25 | 35.6 | 11 |
| cold_switch_30 | session/readOpen | read-model | 0.72 | 0.58 | 1.93 | 0 | 0.06 | 0.34 | 4.75 | 17 | 27 | 20.9 |
| cold_switch_80 | session/readOpen | read-model | 0.99 | 0.48 | 1.6 | 0 | 0.06 | 0.35 | 4.18 | 18 | 25.4 | 21 |
| cold_switch_160 | session/readOpen | read-model | 0.81 | 0.62 | 1.53 | 0 | 0.06 | 0.36 | 4.16 | 18 | 25.4 | 21.3 |
| new_session_reuse_blank | session/readOpen | live | 0 | 0.06 | 0 | 0 | 1.18 | 0.08 | 1.56 | 43 | 89.6 | 0.3 |
| new_session_reuse_blank | session/ensureBlank | live | 0 | 0.02 | 0 | 0 | 0.54 | 0.09 | 0.75 | 114 | 123 | 0.3 |

## 3. Warm Thrash x10 Growth Slope

| Metric | Value |
| --- | ---: |
| p50 / p95 / max paintedMs | 64.3 / 78.1 / 78.1 |
| DOM growth (%) / slope (nodes/switch) | -11.24% / -71.5 |
| Listeners growth (%) / slope (per switch) | -10.34% / -7.1 |
| Total LongTasks / findNextMatchSync (ms) | 0 / 0 |

## 4. Budget Diff Check

| Scenario | Metric | Observed | Budget | Delta | Status |
| --- | --- | ---: | ---: | ---: | --- |
| cold_switch_4 | paintedMs | 206.4 | 150 | +56.4 | OVER BUDGET |
| cold_switch_4 | longTaskCount | 1 | 0 | +1 | OVER BUDGET |
| cold_switch_4 | findNextMatchSyncMs | 0 | 0 | 0 | PASS |
| cold_switch_4 | dshRemoteMachines | 0 | 0 | 0 | PASS |
| cold_switch_4 | dshRemoteStatus | 0 | 0 | 0 | PASS |
| cold_switch_4 | dshAcpCatalog | 0 | 0 | 0 | PASS |
| cold_switch_4 | sweepQuietBotChats | 0 | 0 | 0 | PASS |
| cold_switch_4 | commandsList | 0 | 0 | 0 | PASS |
| cold_switch_4 | skillsList | 0 | 0 | 0 | PASS |
| cold_switch_4 | sessionFollowRttMs | 30.9 | 70 | -39.1 | PASS |
| cold_switch_30 | paintedMs | 162.7 | 150 | +12.7 | OVER BUDGET |
| cold_switch_30 | longTaskCount | 0 | 0 | 0 | PASS |
| cold_switch_30 | findNextMatchSyncMs | 0 | 0 | 0 | PASS |
| cold_switch_30 | dshRemoteMachines | 0 | 0 | 0 | PASS |
| cold_switch_30 | dshRemoteStatus | 0 | 0 | 0 | PASS |
| cold_switch_30 | dshAcpCatalog | 0 | 0 | 0 | PASS |
| cold_switch_30 | sweepQuietBotChats | 0 | 0 | 0 | PASS |
| cold_switch_30 | commandsList | 0 | 0 | 0 | PASS |
| cold_switch_30 | skillsList | 0 | 0 | 0 | PASS |
| cold_switch_30 | sessionFollowRttMs | 34.2 | 70 | -35.8 | PASS |
| cold_switch_80 | paintedMs | 136.4 | 150 | -13.6 | PASS |
| cold_switch_80 | longTaskCount | 0 | 0 | 0 | PASS |
| cold_switch_80 | findNextMatchSyncMs | 0 | 0 | 0 | PASS |
| cold_switch_80 | dshRemoteMachines | 0 | 0 | 0 | PASS |
| cold_switch_80 | dshRemoteStatus | 0 | 0 | 0 | PASS |
| cold_switch_80 | dshAcpCatalog | 0 | 0 | 0 | PASS |
| cold_switch_80 | sweepQuietBotChats | 0 | 0 | 0 | PASS |
| cold_switch_80 | commandsList | 0 | 0 | 0 | PASS |
| cold_switch_80 | skillsList | 0 | 0 | 0 | PASS |
| cold_switch_80 | sessionFollowRttMs | 27.5 | 70 | -42.5 | PASS |
| cold_switch_160 | paintedMs | 137.7 | 150 | -12.3 | PASS |
| cold_switch_160 | longTaskCount | 0 | 0 | 0 | PASS |
| cold_switch_160 | findNextMatchSyncMs | 0 | 0 | 0 | PASS |
| cold_switch_160 | dshRemoteMachines | 0 | 0 | 0 | PASS |
| cold_switch_160 | dshRemoteStatus | 0 | 0 | 0 | PASS |
| cold_switch_160 | dshAcpCatalog | 0 | 0 | 0 | PASS |
| cold_switch_160 | sweepQuietBotChats | 0 | 0 | 0 | PASS |
| cold_switch_160 | commandsList | 0 | 0 | 0 | PASS |
| cold_switch_160 | skillsList | 0 | 0 | 0 | PASS |
| cold_switch_160 | sessionFollowRttMs | 33.9 | 70 | -36.1 | PASS |
| warm_switch_30 | paintedMs | 72.2 | 50 | +22.2 | OVER BUDGET |
| warm_switch_30 | recalcStyleMs | 18.1 | 8 | +10.1 | OVER BUDGET |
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
| warm_switch_160 | paintedMs | 72.6 | 50 | +22.6 | OVER BUDGET |
| warm_switch_160 | recalcStyleMs | 16.9 | 8 | +8.9 | OVER BUDGET |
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
| new_session_reuse_blank | paintedMs | 103.2 | 67 | +36.2 | OVER BUDGET |
| new_session_reuse_blank | longTaskCount | 1 | 0 | +1 | OVER BUDGET |
| new_session_reuse_blank | findNextMatchSyncMs | 0 | 0 | 0 | PASS |
| new_session_reuse_blank | dshRemoteMachines | 0 | 0 | 0 | PASS |
| new_session_reuse_blank | dshRemoteStatus | 0 | 0 | 0 | PASS |
| new_session_reuse_blank | dshAcpCatalog | 0 | 0 | 0 | PASS |
| new_session_reuse_blank | sweepQuietBotChats | 0 | 0 | 0 | PASS |
| new_session_reuse_blank | commandsList | 0 | 0 | 0 | PASS |
| new_session_reuse_blank | skillsList | 0 | 0 | 0 | PASS |
| new_session_reuse_blank | wsOpenCount | 1 | 0 | +1 | OVER BUDGET |
| new_session_reuse_blank | wsCancelCount | 0 | 0 | 0 | PASS |
| warm_thrash_10 | p95PaintedMs | 78.1 | 50 | +28.1 | OVER BUDGET |
| warm_thrash_10 | domGrowthPct | -11.24 | 5 | -16.24 | PASS |
| warm_thrash_10 | listenerGrowthPct | -10.34 | 5 | -15.34 | PASS |
| warm_thrash_10 | longTaskCount | 0 | 0 | 0 | PASS |
| warm_thrash_10 | findNextMatchSyncMs | 0 | 0 | 0 | PASS |
