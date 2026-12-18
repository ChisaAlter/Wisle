# Desktop 80-Session Switch Perf (win32/x64)

- Revision: `cc518659c4f` | MeasuredAt: `2026-12-18T01:15:27.385Z`
- Seeded: **80** V4 Zstd sessions (perf-giant-160 events=1561) | Mode: `gate` | Budget profile: `final`

## 1. Timing, Rendering & Main-Thread Hotspots

| Scenario | T_ack (ms) | T_content (ms) | paintedMs | LongTasks (n / ms) | RecalcStyle (n / ms) | findNextMatchSync (ms) | Nodes (Δ) |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| cold_switch_4 | 247.9 | 444.4 | 539.8 | 2 / 265 | 21 / 54 | 0 | 4016 (+788) |
| cold_switch_30 | 113.3 | 123.5 | 187.4 | 1 / 70 | 13 / 20.8 | 0 | 4524 (+508) |
| cold_switch_80 | 108.6 | 116.4 | 161.4 | 1 / 61 | 16 / 28.3 | 0 | 5395 (+871) |
| cold_switch_160 | 89 | 95.7 | 172.2 | 0 / 0 | 18 / 25.2 | 0 | 6266 (+871) |
| warm_switch_30 | 28.1 | 37.4 | 67.4 | 0 / 0 | 26 / 24.9 | 0 | 6317 (+51) |
| warm_switch_160 | 27.2 | 37.3 | 66.1 | 0 / 0 | 32 / 34.1 | 0 | 6368 (+51) |
| new_session_reuse_blank | 52.3 | 76.8 | 107.1 | 1 / 63 | 36 / 60.2 | 0 | 6494 (+126) |

## 2. Exact Network & WebSocket Counts

| Scenario | /remote/machines | /remote/status | /acp/catalog | sweepQuiet | commands/list | skills/list | follow/readOpen RTT (ms) | ensureBlank (n / ms) | WS open / cancel |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| cold_switch_4 | 0 | 0 | 0 | 0 | 0 | 0 | 45.2 | 0 / n/a | 1 / 0 |
| cold_switch_30 | 0 | 0 | 0 | 0 | 0 | 0 | 50.6 | 0 / n/a | 1 / 0 |
| cold_switch_80 | 0 | 0 | 0 | 0 | 0 | 0 | 45.9 | 0 / n/a | 1 / 0 |
| cold_switch_160 | 0 | 0 | 0 | 0 | 0 | 0 | 37.4 | 0 / n/a | 1 / 0 |
| warm_switch_30 | 0 | 0 | 0 | 0 | 0 | 0 | n/a | 0 / n/a | 0 / 0 |
| warm_switch_160 | 0 | 0 | 0 | 0 | 0 | 0 | n/a | 0 / n/a | 0 / 0 |
| new_session_reuse_blank | 0 | 0 | 0 | 0 | 0 | 0 | n/a | 0 / n/a | 0 / 0 |

## 2.5 End-to-End navigationId Read Trace Breakdown

| Scenario | Endpoint | Source | stat (ms) | read (ms) | decode (ms) | prepare (ms) | proj (ms) | page (ms) | hostTotal (ms) | host->rendererQueue (ms) | clientRtt (ms) | payload (KiB) |
| --- | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| cold_switch_4 | session/readOpen | read-model | 0.99 | 0 | 0 | 0 | 0.12 | 1.09 | 3.05 | 27 | 40.9 | 11 |
| cold_switch_30 | session/readOpen | read-model | 1.01 | 0.46 | 1.78 | 0 | 0.09 | 0.33 | 4.6 | 21 | 30.2 | 20.9 |
| cold_switch_80 | session/readOpen | read-model | 1.26 | 0.37 | 1.89 | 0 | 0.06 | 0.81 | 5.09 | 25 | 35.2 | 21 |
| cold_switch_160 | session/readOpen | read-model | 1.13 | 0.59 | 1.91 | 0 | 0.18 | 0.35 | 4.85 | 17 | 25.8 | 21.3 |
| new_session_reuse_blank | session/ensureBlank | live | 0 | 0.04 | 0 | 0 | 1.31 | 0.07 | 1.61 | 4 | 13.2 | 0.3 |

## 3. Warm Thrash x10 Growth Slope

| Metric | Value |
| --- | ---: |
| p50 / p95 / max paintedMs | 75.7 / 83.2 / 83.2 |
| DOM growth (%) / slope (nodes/switch) | -39.19% / -353.6 |
| Listeners growth (%) / slope (per switch) | -46.09% / -66.09 |
| Total LongTasks / findNextMatchSync (ms) | 0 / 0 |

## 4. Budget Diff Check

| Scenario | Metric | Observed | Budget | Delta | Status |
| --- | --- | ---: | ---: | ---: | --- |
| cold_switch_4 | paintedMs | 539.8 | 150 | +389.8 | OVER BUDGET |
| cold_switch_4 | longTaskCount | 2 | 0 | +2 | OVER BUDGET |
| cold_switch_4 | findNextMatchSyncMs | 0 | 0 | 0 | PASS |
| cold_switch_4 | dshRemoteMachines | 0 | 0 | 0 | PASS |
| cold_switch_4 | dshRemoteStatus | 0 | 0 | 0 | PASS |
| cold_switch_4 | dshAcpCatalog | 0 | 0 | 0 | PASS |
| cold_switch_4 | sweepQuietBotChats | 0 | 0 | 0 | PASS |
| cold_switch_4 | commandsList | 0 | 0 | 0 | PASS |
| cold_switch_4 | skillsList | 0 | 0 | 0 | PASS |
| cold_switch_4 | sessionFollowRttMs | 45.2 | 70 | -24.8 | PASS |
| cold_switch_30 | paintedMs | 187.4 | 150 | +37.4 | OVER BUDGET |
| cold_switch_30 | longTaskCount | 1 | 0 | +1 | OVER BUDGET |
| cold_switch_30 | findNextMatchSyncMs | 0 | 0 | 0 | PASS |
| cold_switch_30 | dshRemoteMachines | 0 | 0 | 0 | PASS |
| cold_switch_30 | dshRemoteStatus | 0 | 0 | 0 | PASS |
| cold_switch_30 | dshAcpCatalog | 0 | 0 | 0 | PASS |
| cold_switch_30 | sweepQuietBotChats | 0 | 0 | 0 | PASS |
| cold_switch_30 | commandsList | 0 | 0 | 0 | PASS |
| cold_switch_30 | skillsList | 0 | 0 | 0 | PASS |
| cold_switch_30 | sessionFollowRttMs | 50.6 | 70 | -19.4 | PASS |
| cold_switch_80 | paintedMs | 161.4 | 150 | +11.4 | OVER BUDGET |
| cold_switch_80 | longTaskCount | 1 | 0 | +1 | OVER BUDGET |
| cold_switch_80 | findNextMatchSyncMs | 0 | 0 | 0 | PASS |
| cold_switch_80 | dshRemoteMachines | 0 | 0 | 0 | PASS |
| cold_switch_80 | dshRemoteStatus | 0 | 0 | 0 | PASS |
| cold_switch_80 | dshAcpCatalog | 0 | 0 | 0 | PASS |
| cold_switch_80 | sweepQuietBotChats | 0 | 0 | 0 | PASS |
| cold_switch_80 | commandsList | 0 | 0 | 0 | PASS |
| cold_switch_80 | skillsList | 0 | 0 | 0 | PASS |
| cold_switch_80 | sessionFollowRttMs | 45.9 | 70 | -24.1 | PASS |
| cold_switch_160 | paintedMs | 172.2 | 150 | +22.2 | OVER BUDGET |
| cold_switch_160 | longTaskCount | 0 | 0 | 0 | PASS |
| cold_switch_160 | findNextMatchSyncMs | 0 | 0 | 0 | PASS |
| cold_switch_160 | dshRemoteMachines | 0 | 0 | 0 | PASS |
| cold_switch_160 | dshRemoteStatus | 0 | 0 | 0 | PASS |
| cold_switch_160 | dshAcpCatalog | 0 | 0 | 0 | PASS |
| cold_switch_160 | sweepQuietBotChats | 0 | 0 | 0 | PASS |
| cold_switch_160 | commandsList | 0 | 0 | 0 | PASS |
| cold_switch_160 | skillsList | 0 | 0 | 0 | PASS |
| cold_switch_160 | sessionFollowRttMs | 37.4 | 70 | -32.6 | PASS |
| warm_switch_30 | paintedMs | 67.4 | 50 | +17.4 | OVER BUDGET |
| warm_switch_30 | recalcStyleMs | 24.9 | 8 | +16.9 | OVER BUDGET |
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
| warm_switch_160 | paintedMs | 66.1 | 50 | +16.1 | OVER BUDGET |
| warm_switch_160 | recalcStyleMs | 34.1 | 8 | +26.1 | OVER BUDGET |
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
| new_session_reuse_blank | paintedMs | 107.1 | 67 | +40.1 | OVER BUDGET |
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
| warm_thrash_10 | p95PaintedMs | 83.2 | 50 | +33.2 | OVER BUDGET |
| warm_thrash_10 | domGrowthPct | -39.19 | 5 | -44.19 | PASS |
| warm_thrash_10 | listenerGrowthPct | -46.09 | 5 | -51.09 | PASS |
| warm_thrash_10 | longTaskCount | 0 | 0 | 0 | PASS |
| warm_thrash_10 | findNextMatchSyncMs | 0 | 0 | 0 | PASS |
