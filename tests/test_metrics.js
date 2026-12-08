import GLib from 'gi://GLib';

import {
    MAX_HISTORY,
    MetricsMonitor,
    computeBatteryPower,
    computeCpuUsage,
    formatDurationCompact,
    formatGiBPairCompact,
    formatPowerCompact,
    formatRateCompact,
    parseMemInfo,
    parseNetDev,
    parseNvidiaSmiCsv,
    parseProcStat,
    pushHistoryValue,
} from '../metrics.js';

function assertEqual(actual, expected, label) {
    if (actual !== expected)
        throw new Error(`${label}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
}

function assertClose(actual, expected, eps, label) {
    if (Math.abs(actual - expected) > eps)
        throw new Error(`${label}: expected ${expected} ± ${eps}, got ${actual}`);
}

// 1. CPU /proc/stat parsing & delta calculation
const stat1 = parseProcStat('cpu  100 0 50 850 0 0 0 0 0 0\ncpu0 50 0 25 425 0 0 0 0 0 0\n');
const stat2 = parseProcStat('cpu  140 10 70 980 0 0 0 0 0 0\n');
assertEqual(stat1.active, 150, 'stat1.active');
assertEqual(stat1.total, 1000, 'stat1.total');
// deltaActive = 220 - 150 = 70; deltaTotal = 1200 - 1000 = 200 -> 35%
assertEqual(computeCpuUsage(stat1, stat2), 35, 'computeCpuUsage');
assertEqual(computeCpuUsage(stat1, stat1), 0, 'computeCpuUsage zero delta');

// 2. /proc/meminfo parsing
const mem = parseMemInfo([
    'MemTotal:       33554432 kB',
    'MemFree:        10000000 kB',
    'MemAvailable:   25165824 kB',
    'SwapTotal:       8388608 kB',
    'SwapFree:        6291456 kB',
].join('\n'));
assertEqual(mem.ramPct, 25, 'ramPct');
assertClose(mem.ramUsedGiB, 8.0, 0.01, 'ramUsedGiB');
assertClose(mem.ramTotalGiB, 32.0, 0.01, 'ramTotalGiB');
assertEqual(mem.swapPct, 25, 'swapPct');
assertClose(mem.swapUsedGiB, 2.0, 0.01, 'swapUsedGiB');

// 3. /proc/net/dev parsing (excludes lo, veth, docker)
const net = parseNetDev([
    'Inter-|   Receive                                                |  Transmit',
    ' face |bytes    packets errs drop fifo frame compressed multicast|bytes    packets errs drop fifo colls carrier compressed',
    '    lo: 999999  10 0 0 0 0 0 0 999999 10 0 0 0 0 0 0',
    'docker0: 50000  10 0 0 0 0 0 0 50000 10 0 0 0 0 0 0',
    '  wlo1: 120000  10 0 0 0 0 0 0  40000 10 0 0 0 0 0 0',
    '  eno1:   5000   1 0 0 0 0 0 0   1000  1 0 0 0 0 0 0',
].join('\n'));
assertEqual(net.rxBytes, 125000, 'net.rxBytes');
assertEqual(net.txBytes, 41000, 'net.txBytes');

// 4. Compact formatting
assertEqual(formatRateCompact(512), '512B', 'formatRateCompact bytes');
assertEqual(formatRateCompact(1536), '1.5K', 'formatRateCompact small KB');
assertEqual(formatRateCompact(125 * 1024), '125K', 'formatRateCompact KB');
assertEqual(formatRateCompact(3.4 * 1024 * 1024), '3.4M', 'formatRateCompact MB');
assertEqual(formatGiBPairCompact(8.24, 30.13), '8.2/30G', 'formatGiBPairCompact');
assertEqual(formatGiBPairCompact(12.6, 30.1), '13/30G', 'formatGiBPairCompact >=10');

// 5. nvidia-smi CSV parsing (4-column and 5-column with power.draw)
const nv4 = parseNvidiaSmiCsv('42, 1536, 6141, 58');
assertEqual(nv4.pct, 42, 'nv4.pct');
assertEqual(nv4.memUsedMB, 1536, 'nv4.memUsedMB');
assertEqual(nv4.memTotalMB, 6141, 'nv4.memTotalMB');
assertEqual(nv4.tempC, 58, 'nv4.tempC');
assertEqual(nv4.powerW, null, 'nv4.powerW');

const nv5 = parseNvidiaSmiCsv('15, 5116, 6141, 49.41, 19.33');
assertEqual(nv5.pct, 15, 'nv5.pct');
assertClose(nv5.powerW, 19.33, 0.01, 'nv5.powerW');

const nvNa = parseNvidiaSmiCsv('0, 8, 6141, 43, [N/A]');
assertEqual(nvNa.powerW, null, 'nvNa.powerW');

// 5a. Battery power & duration calculations
const batDis = computeBatteryPower({
    powerNowUw: 14_200_000,
    energyNowUwh: 42_600_000,
    energyFullUwh: 55_940_000,
    status: 'Discharging',
});
assertClose(batDis.powerW, 14.2, 0.01, 'batDis.powerW');
assertEqual(batDis.timeRemainingMin, 180, 'batDis.timeRemainingMin');

const batVi = computeBatteryPower({
    currentNowUa: 2_500_000,
    voltageNowUv: 16_000_000,
    energyNowUwh: 20_000_000,
    energyFullUwh: 60_000_000,
    status: 'Charging',
});
assertClose(batVi.powerW, 40.0, 0.01, 'batVi.powerW');
assertEqual(batVi.timeRemainingMin, 60, 'batVi.timeRemainingMin');

assertEqual(formatPowerCompact(14.24), '14.2W', 'formatPowerCompact discharge');
assertEqual(formatPowerCompact(42.5, {charging: true}), '+42.5W', 'formatPowerCompact charge');
assertEqual(formatPowerCompact(24.52, {estimated: true}), '~24.5W', 'formatPowerCompact estimated');
assertEqual(formatDurationCompact(200), '3h20m', 'formatDurationCompact');
assertEqual(formatDurationCompact(45), '45m', 'formatDurationCompact <1h');

// 5b. Rolling history ring buffer
const hist = [];
for (let i = 1; i <= MAX_HISTORY + 5; i++)
    pushHistoryValue(hist, i);
assertEqual(hist.length, MAX_HISTORY, 'history length bounded by MAX_HISTORY');
assertEqual(hist[0], 6, 'history drops oldest entries');
assertEqual(hist[hist.length - 1], MAX_HISTORY + 5, 'history keeps newest entry');

// 6. Live async MetricsMonitor smoke check (wait for 2nd sample so CPU/history populate)
const loop = GLib.MainLoop.new(null, false);
const monitor = new MetricsMonitor();
let gotSnapshot = null;
let sampleCount = 0;

monitor.addListener(snapshot => {
    sampleCount++;
    gotSnapshot = snapshot;
    if (sampleCount >= 2 && snapshot.diskPct !== null && snapshot.history.cpu.length >= 1)
        loop.quit();
});

GLib.timeout_add(GLib.PRIORITY_DEFAULT, 2500, () => {
    loop.quit();
    return GLib.SOURCE_REMOVE;
});

loop.run();
monitor.destroy();

if (!gotSnapshot)
    throw new Error('MetricsMonitor did not emit a live snapshot');
if (gotSnapshot.ramTotalGiB <= 0 || gotSnapshot.ramPct < 0 || gotSnapshot.ramPct > 100)
    throw new Error(`Invalid live RAM snapshot: ${JSON.stringify(gotSnapshot)}`);
if (!Array.isArray(gotSnapshot.history?.ram) || gotSnapshot.history.ram.length < 1)
    throw new Error(`Missing RAM history in snapshot: ${JSON.stringify(gotSnapshot.history)}`);
if (!Array.isArray(gotSnapshot.history?.cpu) || gotSnapshot.history.cpu.length < 1)
    throw new Error(`Missing CPU history after warm sample: ${JSON.stringify(gotSnapshot.history)}`);

print(`PASS: All metrics unit tests and live sample OK (RAM=${gotSnapshot.ramPct}%, iGPU=${gotSnapshot.igpuPct}%, Disk=${gotSnapshot.diskPct}%, CPU_temp=${gotSnapshot.cpuTempC}C, dGPU_present=${gotSnapshot.dgpuPresent}, dGPU_active=${gotSnapshot.dgpuActive}, hist_cpu=${gotSnapshot.history.cpu.length})`);
