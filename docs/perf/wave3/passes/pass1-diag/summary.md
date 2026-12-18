# Desktop 80-Session Switch Perf (win32/x64)

- Revision: `cc518659c4f` | MeasuredAt: `2026-12-18T01:16:47.121Z`
- Seeded: **80** V4 Zstd sessions (perf-giant-160 events=1561) | Mode: `report-only` | Budget profile: `final`

## 1. Timing, Rendering & Main-Thread Hotspots

| Scenario | T_ack (ms) | T_content (ms) | paintedMs | LongTasks (n / ms) | RecalcStyle (n / ms) | findNextMatchSync (ms) | Nodes (Δ) |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| cold_switch_4 | 348 | 549.8 | 637.7 | 3 / 382 | 21 / 58.2 | 0 | 4671 (+1781) |
| cold_switch_30 | 183.2 | 196.8 | 281.3 | 2 / 176 | 12 / 35.8 | 0 | 5620 (+949) |
| cold_switch_80 | 164.1 | 175 | 216.5 | 1 / 60 | 27 / 30.4 | 0 | 6491 (+871) |
| cold_switch_160 | 82.2 | 91.2 | 138.5 | 1 / 50 | 17 / 26.7 | 0 | 7362 (+871) |
| warm_switch_30 | 31.8 | 42.1 | 75.9 | 0 / 0 | 22 / 31.3 | 0 | 7413 (+51) |
| warm_switch_160 | 77.6 | 90 | 107.7 | 1 / 91 | 26 / 34.1 | 0 | 7524 (+111) |
| new_session_reuse_blank | 168.7 | 219.7 | 332.9 | 2 / 300 | 25 / 62.9 | 0 | 8273 (+749) |

## 2. Exact Network & WebSocket Counts

| Scenario | /remote/machines | /remote/status | /acp/catalog | sweepQuiet | commands/list | skills/list | follow/readOpen RTT (ms) | ensureBlank (n / ms) | WS open / cancel |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| cold_switch_4 | 0 | 0 | 0 | 0 | 0 | 0 | 42 | 0 / n/a | 1 / 0 |
| cold_switch_30 | 0 | 0 | 0 | 0 | 0 | 0 | 49.1 | 0 / n/a | 1 / 0 |
| cold_switch_80 | 0 | 0 | 0 | 0 | 0 | 0 | 107.5 | 0 / n/a | 1 / 0 |
| cold_switch_160 | 0 | 0 | 0 | 0 | 0 | 0 | 36.2 | 0 / n/a | 1 / 0 |
| warm_switch_30 | 0 | 0 | 0 | 0 | 0 | 0 | n/a | 0 / n/a | 0 / 0 |
| warm_switch_160 | 0 | 0 | 0 | 0 | 0 | 0 | n/a | 0 / n/a | 0 / 0 |
| new_session_reuse_blank | 0 | 0 | 0 | 0 | 0 | 0 | n/a | 0 / n/a | 0 / 0 |

## 2.5 End-to-End navigationId Read Trace Breakdown

| Scenario | Endpoint | Source | stat (ms) | read (ms) | decode (ms) | prepare (ms) | proj (ms) | page (ms) | hostTotal (ms) | host->rendererQueue (ms) | clientRtt (ms) | payload (KiB) |
| --- | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| cold_switch_4 | session/readOpen | read-model | 0.82 | 0 | 0 | 0 | 0.06 | 0.77 | 2.12 | 60 | 74.3 | 11 |
| cold_switch_30 | session/readOpen | read-model | 1.51 | 0.45 | 1.65 | 0 | 0.06 | 0.31 | 5.01 | 37 | 48.7 | 20.9 |
| cold_switch_80 | session/readOpen | read-model | 1.54 | 83.15 | 2.08 | 0 | 0.1 | 0.49 | 88.27 | 5 | 98.6 | 21 |
| cold_switch_160 | session/readOpen | read-model | 0.99 | 0.61 | 1.49 | 0 | 0.12 | 0.55 | 4.48 | 17 | 25 | 21.3 |
| new_session_reuse_blank | session/ensureBlank | live | 0 | 0.04 | 0 | 0 | 0.93 | 0.11 | 1.25 | 4 | 13.2 | 0.3 |

## 3. Warm Thrash x10 Growth Slope

| Metric | Value |
| --- | ---: |
| p50 / p95 / max paintedMs | 58.9 / 82 / 82 |
| DOM growth (%) / slope (nodes/switch) | -44.48% / -369.56 |
| Listeners growth (%) / slope (per switch) | -39.23% / -39.66 |
| Total LongTasks / findNextMatchSync (ms) | 0 / 0 |

## 4. Budget Diff Check

| Scenario | Metric | Observed | Budget | Delta | Status |
| --- | --- | ---: | ---: | ---: | --- |
| cold_switch_4 | paintedMs | 637.7 | 150 | +487.7 | OVER BUDGET |
| cold_switch_4 | longTaskCount | 3 | 0 | +3 | OVER BUDGET |
| cold_switch_4 | findNextMatchSyncMs | 0 | 0 | 0 | PASS |
| cold_switch_4 | dshRemoteMachines | 0 | 0 | 0 | PASS |
| cold_switch_4 | dshRemoteStatus | 0 | 0 | 0 | PASS |
| cold_switch_4 | dshAcpCatalog | 0 | 0 | 0 | PASS |
| cold_switch_4 | sweepQuietBotChats | 0 | 0 | 0 | PASS |
| cold_switch_4 | commandsList | 0 | 0 | 0 | PASS |
| cold_switch_4 | skillsList | 0 | 0 | 0 | PASS |
| cold_switch_4 | sessionFollowRttMs | 42 | 70 | -28 | PASS |
| cold_switch_30 | paintedMs | 281.3 | 150 | +131.3 | OVER BUDGET |
| cold_switch_30 | longTaskCount | 2 | 0 | +2 | OVER BUDGET |
| cold_switch_30 | findNextMatchSyncMs | 0 | 0 | 0 | PASS |
| cold_switch_30 | dshRemoteMachines | 0 | 0 | 0 | PASS |
| cold_switch_30 | dshRemoteStatus | 0 | 0 | 0 | PASS |
| cold_switch_30 | dshAcpCatalog | 0 | 0 | 0 | PASS |
| cold_switch_30 | sweepQuietBotChats | 0 | 0 | 0 | PASS |
| cold_switch_30 | commandsList | 0 | 0 | 0 | PASS |
| cold_switch_30 | skillsList | 0 | 0 | 0 | PASS |
| cold_switch_30 | sessionFollowRttMs | 49.1 | 70 | -20.9 | PASS |
| cold_switch_80 | paintedMs | 216.5 | 150 | +66.5 | OVER BUDGET |
| cold_switch_80 | longTaskCount | 1 | 0 | +1 | OVER BUDGET |
| cold_switch_80 | findNextMatchSyncMs | 0 | 0 | 0 | PASS |
| cold_switch_80 | dshRemoteMachines | 0 | 0 | 0 | PASS |
| cold_switch_80 | dshRemoteStatus | 0 | 0 | 0 | PASS |
| cold_switch_80 | dshAcpCatalog | 0 | 0 | 0 | PASS |
| cold_switch_80 | sweepQuietBotChats | 0 | 0 | 0 | PASS |
| cold_switch_80 | commandsList | 0 | 0 | 0 | PASS |
| cold_switch_80 | skillsList | 0 | 0 | 0 | PASS |
| cold_switch_80 | sessionFollowRttMs | 107.5 | 70 | +37.5 | OVER BUDGET |
| cold_switch_160 | paintedMs | 138.5 | 150 | -11.5 | PASS |
| cold_switch_160 | longTaskCount | 1 | 0 | +1 | OVER BUDGET |
| cold_switch_160 | findNextMatchSyncMs | 0 | 0 | 0 | PASS |
| cold_switch_160 | dshRemoteMachines | 0 | 0 | 0 | PASS |
| cold_switch_160 | dshRemoteStatus | 0 | 0 | 0 | PASS |
| cold_switch_160 | dshAcpCatalog | 0 | 0 | 0 | PASS |
| cold_switch_160 | sweepQuietBotChats | 0 | 0 | 0 | PASS |
| cold_switch_160 | commandsList | 0 | 0 | 0 | PASS |
| cold_switch_160 | skillsList | 0 | 0 | 0 | PASS |
| cold_switch_160 | sessionFollowRttMs | 36.2 | 70 | -33.8 | PASS |
| warm_switch_30 | paintedMs | 75.9 | 50 | +25.9 | OVER BUDGET |
| warm_switch_30 | recalcStyleMs | 31.3 | 8 | +23.3 | OVER BUDGET |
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
| warm_switch_160 | paintedMs | 107.7 | 50 | +57.7 | OVER BUDGET |
| warm_switch_160 | recalcStyleMs | 34.1 | 8 | +26.1 | OVER BUDGET |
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
| new_session_reuse_blank | paintedMs | 332.9 | 67 | +265.9 | OVER BUDGET |
| new_session_reuse_blank | longTaskCount | 2 | 0 | +2 | OVER BUDGET |
| new_session_reuse_blank | findNextMatchSyncMs | 0 | 0 | 0 | PASS |
| new_session_reuse_blank | dshRemoteMachines | 0 | 0 | 0 | PASS |
| new_session_reuse_blank | dshRemoteStatus | 0 | 0 | 0 | PASS |
| new_session_reuse_blank | dshAcpCatalog | 0 | 0 | 0 | PASS |
| new_session_reuse_blank | sweepQuietBotChats | 0 | 0 | 0 | PASS |
| new_session_reuse_blank | commandsList | 0 | 0 | 0 | PASS |
| new_session_reuse_blank | skillsList | 0 | 0 | 0 | PASS |
| new_session_reuse_blank | wsOpenCount | 0 | 0 | 0 | PASS |
| new_session_reuse_blank | wsCancelCount | 0 | 0 | 0 | PASS |
| warm_thrash_10 | p95PaintedMs | 82 | 50 | +32 | OVER BUDGET |
| warm_thrash_10 | domGrowthPct | -44.48 | 5 | -49.48 | PASS |
| warm_thrash_10 | listenerGrowthPct | -39.23 | 5 | -44.23 | PASS |
| warm_thrash_10 | longTaskCount | 0 | 0 | 0 | PASS |
| warm_thrash_10 | findNextMatchSyncMs | 0 | 0 | 0 | PASS |
