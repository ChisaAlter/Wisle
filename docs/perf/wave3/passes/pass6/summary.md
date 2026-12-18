# Desktop 80-Session Switch Perf (win32/x64)

- Revision: `cc518659c4f` | MeasuredAt: `2026-12-18T02:31:27.011Z`
- Seeded: **80** V4 Zstd sessions (perf-giant-160 events=1561) | Mode: `gate` | Budget profile: `final`

## 1. Timing, Rendering & Main-Thread Hotspots

| Scenario | T_ack (ms) | T_content (ms) | paintedMs | LongTasks (n / ms) | RecalcStyle (n / ms) | findNextMatchSync (ms) | Nodes (Δ) |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| cold_switch_4 | 224.2 | 229.5 | 273.7 | 1 / 101 | 22 / 118.4 | 0 | 4054 (+743) |
| cold_switch_30 | 133.9 | 136.2 | 167.3 | 1 / 54 | 18 / 37.1 | 0 | 4854 (+800) |
| cold_switch_80 | 127.8 | 128.8 | 155 | 0 / 0 | 14 / 26 | 0 | 5614 (+760) |
| cold_switch_160 | 110.2 | 111.7 | 140.9 | 0 / 0 | 13 / 29 | 0 | 6374 (+760) |
| warm_switch_30 | 41.9 | 42.8 | 77 | 0 / 0 | 6 / 13.7 | 0 | 5793 (-581) |
| warm_switch_160 | 35.2 | 36.9 | 69.1 | 0 / 0 | 6 / 11.9 | 0 | 5795 (+2) |
| new_session_reuse_blank | 77.6 | 78.2 | 128.8 | 1 / 50 | 19 / 31.5 | 0 | 5873 (+78) |

## 2. Exact Network & WebSocket Counts

| Scenario | /remote/machines | /remote/status | /acp/catalog | sweepQuiet | commands/list | skills/list | follow/readOpen RTT (ms) | ensureBlank (n / ms) | WS open / cancel |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| cold_switch_4 | 0 | 0 | 0 | 0 | 0 | 0 | 54 | 0 / n/a | 1 / 0 |
| cold_switch_30 | 0 | 0 | 0 | 0 | 0 | 0 | 43.6 | 0 / n/a | 1 / 0 |
| cold_switch_80 | 0 | 0 | 0 | 0 | 0 | 0 | 28.4 | 0 / n/a | 1 / 0 |
| cold_switch_160 | 0 | 0 | 0 | 0 | 0 | 0 | 47 | 0 / n/a | 1 / 0 |
| warm_switch_30 | 0 | 0 | 0 | 0 | 0 | 0 | n/a | 0 / n/a | 0 / 0 |
| warm_switch_160 | 0 | 0 | 0 | 0 | 0 | 0 | n/a | 0 / n/a | 0 / 0 |
| new_session_reuse_blank | 0 | 0 | 0 | 0 | 0 | 0 | n/a | 0 / n/a | 0 / 0 |

## 2.5 End-to-End navigationId Read Trace Breakdown

| Scenario | Endpoint | Source | stat (ms) | read (ms) | decode (ms) | prepare (ms) | proj (ms) | page (ms) | hostTotal (ms) | host->rendererQueue (ms) | clientRtt (ms) | payload (KiB) |
| --- | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| cold_switch_4 | session/readOpen | read-model | 2.79 | 0 | 0 | 0 | 0.07 | 0.92 | 4.38 | 35 | 53.9 | 11 |
| cold_switch_30 | session/readOpen | read-model | 2.82 | 0.46 | 4.26 | 0 | 0.08 | 0.5 | 9.31 | 23 | 41.6 | 20.9 |
| cold_switch_80 | session/readOpen | read-model | 0.84 | 0.34 | 1.61 | 0 | 0.07 | 0.33 | 3.8 | 21 | 31.7 | 21 |
| cold_switch_160 | session/readOpen | read-model | 3.21 | 1.01 | 1.62 | 0 | 0.06 | 0.56 | 7.22 | 15 | 28.6 | 21.3 |
| new_session_reuse_blank | session/ensureBlank | live | 0 | 0.03 | 0 | 0 | 0.72 | 0.15 | 1.05 | 5 | 14.7 | 0.3 |

## 3. Warm Thrash x10 Growth Slope

| Metric | Value |
| --- | ---: |
| p50 / p95 / max paintedMs | 77.9 / 99 / 99 |
| DOM growth (%) / slope (nodes/switch) | 0.3% / 2 |
| Listeners growth (%) / slope (per switch) | 0% / 0 |
| Total LongTasks / findNextMatchSync (ms) | 1 / 0 |

## 4. Budget Diff Check

| Scenario | Metric | Observed | Budget | Delta | Status |
| --- | --- | ---: | ---: | ---: | --- |
| cold_switch_4 | paintedMs | 273.7 | 150 | +123.7 | OVER BUDGET |
| cold_switch_4 | longTaskCount | 1 | 0 | +1 | OVER BUDGET |
| cold_switch_4 | findNextMatchSyncMs | 0 | 0 | 0 | PASS |
| cold_switch_4 | dshRemoteMachines | 0 | 0 | 0 | PASS |
| cold_switch_4 | dshRemoteStatus | 0 | 0 | 0 | PASS |
| cold_switch_4 | dshAcpCatalog | 0 | 0 | 0 | PASS |
| cold_switch_4 | sweepQuietBotChats | 0 | 0 | 0 | PASS |
| cold_switch_4 | commandsList | 0 | 0 | 0 | PASS |
| cold_switch_4 | skillsList | 0 | 0 | 0 | PASS |
| cold_switch_4 | sessionFollowRttMs | 54 | 70 | -16 | PASS |
| cold_switch_30 | paintedMs | 167.3 | 150 | +17.3 | OVER BUDGET |
| cold_switch_30 | longTaskCount | 1 | 0 | +1 | OVER BUDGET |
| cold_switch_30 | findNextMatchSyncMs | 0 | 0 | 0 | PASS |
| cold_switch_30 | dshRemoteMachines | 0 | 0 | 0 | PASS |
| cold_switch_30 | dshRemoteStatus | 0 | 0 | 0 | PASS |
| cold_switch_30 | dshAcpCatalog | 0 | 0 | 0 | PASS |
| cold_switch_30 | sweepQuietBotChats | 0 | 0 | 0 | PASS |
| cold_switch_30 | commandsList | 0 | 0 | 0 | PASS |
| cold_switch_30 | skillsList | 0 | 0 | 0 | PASS |
| cold_switch_30 | sessionFollowRttMs | 43.6 | 70 | -26.4 | PASS |
| cold_switch_80 | paintedMs | 155 | 150 | +5 | OVER BUDGET |
| cold_switch_80 | longTaskCount | 0 | 0 | 0 | PASS |
| cold_switch_80 | findNextMatchSyncMs | 0 | 0 | 0 | PASS |
| cold_switch_80 | dshRemoteMachines | 0 | 0 | 0 | PASS |
| cold_switch_80 | dshRemoteStatus | 0 | 0 | 0 | PASS |
| cold_switch_80 | dshAcpCatalog | 0 | 0 | 0 | PASS |
| cold_switch_80 | sweepQuietBotChats | 0 | 0 | 0 | PASS |
| cold_switch_80 | commandsList | 0 | 0 | 0 | PASS |
| cold_switch_80 | skillsList | 0 | 0 | 0 | PASS |
| cold_switch_80 | sessionFollowRttMs | 28.4 | 70 | -41.6 | PASS |
| cold_switch_160 | paintedMs | 140.9 | 150 | -9.1 | PASS |
| cold_switch_160 | longTaskCount | 0 | 0 | 0 | PASS |
| cold_switch_160 | findNextMatchSyncMs | 0 | 0 | 0 | PASS |
| cold_switch_160 | dshRemoteMachines | 0 | 0 | 0 | PASS |
| cold_switch_160 | dshRemoteStatus | 0 | 0 | 0 | PASS |
| cold_switch_160 | dshAcpCatalog | 0 | 0 | 0 | PASS |
| cold_switch_160 | sweepQuietBotChats | 0 | 0 | 0 | PASS |
| cold_switch_160 | commandsList | 0 | 0 | 0 | PASS |
| cold_switch_160 | skillsList | 0 | 0 | 0 | PASS |
| cold_switch_160 | sessionFollowRttMs | 47 | 70 | -23 | PASS |
| warm_switch_30 | paintedMs | 77 | 50 | +27 | OVER BUDGET |
| warm_switch_30 | recalcStyleMs | 13.7 | 8 | +5.7 | OVER BUDGET |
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
| warm_switch_160 | paintedMs | 69.1 | 50 | +19.1 | OVER BUDGET |
| warm_switch_160 | recalcStyleMs | 11.9 | 8 | +3.9 | OVER BUDGET |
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
| new_session_reuse_blank | paintedMs | 128.8 | 67 | +61.8 | OVER BUDGET |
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
| warm_thrash_10 | p95PaintedMs | 99 | 50 | +49 | OVER BUDGET |
| warm_thrash_10 | domGrowthPct | 0.3 | 5 | -4.7 | PASS |
| warm_thrash_10 | listenerGrowthPct | 0 | 5 | -5 | PASS |
| warm_thrash_10 | longTaskCount | 1 | 0 | +1 | OVER BUDGET |
| warm_thrash_10 | findNextMatchSyncMs | 0 | 0 | 0 | PASS |
