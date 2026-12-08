import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

const TEXT_DECODER = new TextDecoder();
export const MAX_HISTORY = 32;

/**
 * Append a numeric value to a bounded rolling history array.
 *
 * @param {number[]} list
 * @param {number} value
 * @param {number} [limit]
 * @returns {number[]}
 */
export function pushHistoryValue(list, value, limit = MAX_HISTORY) {
    list.push(Number.isFinite(value) ? value : 0);
    if (list.length > limit)
        list.splice(0, list.length - limit);
    return list;
}

/**
 * Promisified async file read without mutating global Gio prototypes.
 *
 * @param {string} path - Absolute file path
 * @param {Gio.Cancellable|null} cancellable - Optional cancellable
 * @returns {Promise<string|null>} Decoded UTF-8 file contents or null on error
 */
export function readFileTextAsync(path, cancellable = null) {
    const file = Gio.File.new_for_path(path);
    return new Promise(resolve => {
        file.load_contents_async(cancellable, (src, res) => {
            try {
                const [ok, bytes] = src.load_contents_finish(res);
                resolve(ok ? TEXT_DECODER.decode(bytes) : null);
            } catch {
                resolve(null);
            }
        });
    });
}

/**
 * Promisified async subprocess stdout reader without mutating global prototypes.
 *
 * @param {string[]} argv - Command and arguments
 * @param {Gio.Cancellable|null} cancellable - Optional cancellable
 * @returns {Promise<string|null>} Trimmed stdout or null on failure
 */
function runCommandTextAsync(argv, cancellable = null) {
    return new Promise(resolve => {
        try {
            const proc = Gio.Subprocess.new(
                argv,
                Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_SILENCE
            );
            proc.communicate_utf8_async(null, cancellable, (src, res) => {
                try {
                    const [, stdout] = src.communicate_utf8_finish(res);
                    if (src.get_successful() && stdout)
                        resolve(stdout.trim());
                    else
                        resolve(null);
                } catch {
                    resolve(null);
                }
            });
        } catch {
            resolve(null);
        }
    });
}

/**
 * Promisified filesystem usage query via Gio.
 *
 * @param {string} path - Mount path to inspect
 * @param {Gio.Cancellable|null} cancellable - Optional cancellable
 * @returns {Promise<{usedBytes: number, totalBytes: number, pct: number}|null>}
 */
function queryFilesystemUsageAsync(path, cancellable = null) {
    const file = Gio.File.new_for_path(path);
    return new Promise(resolve => {
        file.query_filesystem_info_async(
            'filesystem::size,filesystem::used,filesystem::free',
            GLib.PRIORITY_DEFAULT,
            cancellable,
            (src, res) => {
                try {
                    const info = src.query_filesystem_info_finish(res);
                    const total = info.get_attribute_uint64('filesystem::size');
                    let used = info.get_attribute_uint64('filesystem::used');
                    if (used === 0 && total > 0) {
                        const free = info.get_attribute_uint64('filesystem::free');
                        used = Math.max(0, total - free);
                    }
                    if (!total || total <= 0) {
                        resolve(null);
                        return;
                    }
                    const pct = Math.min(100, Math.max(0, Math.round((used / total) * 100)));
                    resolve({usedBytes: used, totalBytes: total, pct});
                } catch {
                    resolve(null);
                }
            }
        );
    });
}

/**
 * Parse aggregate CPU jiffies from /proc/stat text.
 *
 * @param {string} text - Contents of /proc/stat
 * @returns {{active: number, idle: number, total: number}|null}
 */
export function parseProcStat(text) {
    if (!text)
        return null;
    const line = text.split('\n').find(l => l.startsWith('cpu '));
    if (!line)
        return null;
    const parts = line.trim().split(/\s+/).slice(1).map(n => Number.parseInt(n, 10) || 0);
    if (parts.length < 4)
        return null;

    const user = parts[0];
    const nice = parts[1];
    const system = parts[2];
    const idle = parts[3];
    const iowait = parts[4] ?? 0;
    const irq = parts[5] ?? 0;
    const softirq = parts[6] ?? 0;
    const steal = parts[7] ?? 0;

    const idleTotal = idle + iowait;
    const activeTotal = user + nice + system + irq + softirq + steal;
    return {
        active: activeTotal,
        idle: idleTotal,
        total: activeTotal + idleTotal,
    };
}

/**
 * Compute CPU percentage delta between two /proc/stat samples.
 *
 * @param {{active: number, total: number}|null} prev
 * @param {{active: number, total: number}|null} curr
 * @returns {number|null} Rounded percentage 0..100
 */
export function computeCpuUsage(prev, curr) {
    if (!prev || !curr)
        return null;
    const deltaTotal = curr.total - prev.total;
    const deltaActive = curr.active - prev.active;
    if (deltaTotal <= 0 || deltaActive < 0)
        return 0;
    return Math.min(100, Math.max(0, Math.round((deltaActive / deltaTotal) * 100)));
}

/**
 * Parse RAM and Swap usage from /proc/meminfo text.
 *
 * @param {string} text - Contents of /proc/meminfo
 * @returns {{ramPct: number, ramUsedGiB: number, ramTotalGiB: number, swapPct: number|null, swapUsedGiB: number, swapTotalGiB: number}|null}
 */
export function parseMemInfo(text) {
    if (!text)
        return null;

    const values = {};
    for (const line of text.split('\n')) {
        const match = /^([A-Za-z0-9_()]+):\s+(\d+)/.exec(line);
        if (match)
            values[match[1]] = Number.parseInt(match[2], 10);
    }

    const totalKb = values.MemTotal;
    if (!totalKb || totalKb <= 0)
        return null;

    const availKb = values.MemAvailable ??
        ((values.MemFree ?? 0) + (values.Buffers ?? 0) + (values.Cached ?? 0));
    const usedKb = Math.max(0, totalKb - availKb);
    const kbToGiB = 1024 * 1024;

    const swapTotalKb = values.SwapTotal ?? 0;
    const swapFreeKb = values.SwapFree ?? 0;
    const swapUsedKb = Math.max(0, swapTotalKb - swapFreeKb);

    return {
        ramPct: Math.min(100, Math.max(0, Math.round((usedKb / totalKb) * 100))),
        ramUsedGiB: usedKb / kbToGiB,
        ramTotalGiB: totalKb / kbToGiB,
        swapPct: swapTotalKb > 0
            ? Math.min(100, Math.max(0, Math.round((swapUsedKb / swapTotalKb) * 100)))
            : null,
        swapUsedGiB: swapUsedKb / kbToGiB,
        swapTotalGiB: swapTotalKb / kbToGiB,
    };
}

/**
 * Parse aggregate RX/TX bytes across non-loopback interfaces from /proc/net/dev.
 *
 * @param {string} text - Contents of /proc/net/dev
 * @returns {{rxBytes: number, txBytes: number}|null}
 */
export function parseNetDev(text) {
    if (!text)
        return null;

    let rxBytes = 0;
    let txBytes = 0;
    const lines = text.split('\n').slice(2);
    for (const raw of lines) {
        const line = raw.trim();
        if (!line || !line.includes(':'))
            continue;
        const [ifaceRaw, rest] = line.split(':', 2);
        const iface = ifaceRaw.trim();
        if (iface === 'lo' || iface.startsWith('veth') || iface.startsWith('docker'))
            continue;
        const cols = rest.trim().split(/\s+/);
        if (cols.length < 9)
            continue;
        rxBytes += Number.parseInt(cols[0], 10) || 0;
        txBytes += Number.parseInt(cols[8], 10) || 0;
    }
    return {rxBytes, txBytes};
}

/**
 * Format byte-per-second rate concisely to fit inside a narrow dock column.
 *
 * @param {number} bytesPerSec
 * @returns {string}
 */
export function formatRateCompact(bytesPerSec) {
    if (!Number.isFinite(bytesPerSec) || bytesPerSec < 0)
        return '0B';
    if (bytesPerSec < 1024)
        return `${Math.round(bytesPerSec)}B`;
    const kb = bytesPerSec / 1024;
    if (kb < 100)
        return `${kb < 10 ? kb.toFixed(1) : Math.round(kb)}K`;
    const mb = kb / 1024;
    if (mb < 1)
        return `${Math.round(kb)}K`;
    if (mb < 100)
        return `${mb < 10 ? mb.toFixed(1) : Math.round(mb)}M`;
    const gb = mb / 1024;
    return `${gb.toFixed(1)}G`;
}

/**
 * Format used/total GiB compactly (e.g. "8.2/30G").
 *
 * @param {number} usedGiB
 * @param {number} totalGiB
 * @returns {string}
 */
export function formatGiBPairCompact(usedGiB, totalGiB) {
    if (!Number.isFinite(usedGiB) || !Number.isFinite(totalGiB) || totalGiB <= 0)
        return '';
    const usedStr = usedGiB < 10 ? usedGiB.toFixed(1) : `${Math.round(usedGiB)}`;
    const totalStr = totalGiB < 10 ? totalGiB.toFixed(1) : `${Math.round(totalGiB)}`;
    return `${usedStr}/${totalStr}G`;
}

/**
 * Format power draw in Watts concisely to fit inside a narrow dock column.
 *
 * @param {number|null} watts
 * @param {{charging?: boolean, estimated?: boolean}} [opts]
 * @returns {string}
 */
export function formatPowerCompact(watts, {charging = false, estimated = false} = {}) {
    if (!Number.isFinite(watts) || watts < 0)
        return '';
    const rounded = watts >= 100 ? `${Math.round(watts)}W` : `${watts.toFixed(1)}W`;
    if (charging)
        return `+${rounded}`;
    if (estimated)
        return `~${rounded}`;
    return rounded;
}

/**
 * Format energy in Watt-hours concisely (e.g. "0.42Wh", "12.4Wh", "128Wh").
 *
 * @param {number|null} wh
 * @returns {string}
 */
export function formatEnergyCompact(wh) {
    if (!Number.isFinite(wh) || wh < 0)
        return '0.00Wh';
    if (wh < 10)
        return `${wh.toFixed(2)}Wh`;
    if (wh < 100)
        return `${wh.toFixed(1)}Wh`;
    return `${Math.round(wh)}Wh`;
}

/**
 * Format duration in seconds into a readable string (e.g. "42s", "15m", "2h 07m").
 *
 * @param {number} seconds
 * @returns {string}
 */
export function formatSecondsDuration(seconds) {
    if (!Number.isFinite(seconds) || seconds < 0)
        return '0s';
    const total = Math.round(seconds);
    if (total < 60)
        return `${total}s`;
    const mins = Math.floor(total / 60);
    if (mins < 60)
        return `${mins}m`;
    const hrs = Math.floor(mins / 60);
    const remMins = mins % 60;
    return remMins > 0 ? `${hrs}h ${remMins}m` : `${hrs}h`;
}

export function getSessionStorePath() {
    return GLib.build_filenamev([GLib.get_user_data_dir(), 'dock-stats', 'sessions.json']);
}

export function detectSystemSessionId() {
    const bootId = readSmallFileSync('/proc/sys/kernel/random/boot_id') || 'unknown-boot';
    let sessionId = readSmallFileSync('/proc/self/sessionid');
    if (!sessionId || sessionId === '4294967295')
        sessionId = GLib.getenv('XDG_SESSION_ID') || '0';
    return {
        bootId,
        sessionId,
        sessionKey: `${bootId}:${sessionId}`,
    };
}

export function loadSessionStore(storePath = getSessionStorePath()) {
    const raw = readSmallFileSync(storePath);
    if (!raw)
        return {version: 1, clearedSeq: 0, sessions: []};
    try {
        const parsed = JSON.parse(raw);
        if (parsed && Array.isArray(parsed.sessions)) {
            return {
                version: 1,
                clearedSeq: Number.isFinite(parsed.clearedSeq) ? parsed.clearedSeq : 0,
                sessions: parsed.sessions,
            };
        }
    } catch {
        // Ignore corrupted store and start fresh
    }
    return {version: 1, clearedSeq: 0, sessions: []};
}

export function saveSessionStore(storePath, data) {
    try {
        const dirPath = GLib.path_get_dirname(storePath);
        GLib.mkdir_with_parents(dirPath, 0o755);
        const file = Gio.File.new_for_path(storePath);
        const payload = JSON.stringify(data, null, 2);
        file.replace_contents(
            new TextEncoder().encode(payload),
            null,
            false,
            Gio.FileCreateFlags.REPLACE_DESTINATION,
            null
        );
        return true;
    } catch {
        return false;
    }
}

export function clearSessionHistory(storePath = getSessionStorePath(), keepCurrentId = null) {
    const data = loadSessionStore(storePath);
    const kept = keepCurrentId
        ? data.sessions.filter(s => s.id === keepCurrentId)
        : [];
    const next = {
        version: 1,
        clearedSeq: (data.clearedSeq ?? 0) + 1,
        sessions: kept,
    };
    saveSessionStore(storePath, next);
    return next;
}

/**
 * Tracks cumulative energy (Wh) per Linux boot/login session and persists records to disk.
 */
export class SessionPowerTracker {
    constructor({
        storePath = getSessionStorePath(),
        sessionInfo = detectSystemSessionId(),
        maxSessions = 100,
    } = {}) {
        this._storePath = storePath;
        this._maxSessions = maxSessions;
        this._data = loadSessionStore(storePath);
        this._knownClearedSeq = this._data.clearedSeq ?? 0;
        this._dirty = false;
        this._lastSaveUs = 0;

        let existing = this._data.sessions.find(s => s.id === sessionInfo.sessionKey);
        if (!existing) {
            const nowIso = new Date().toISOString();
            existing = {
                id: sessionInfo.sessionKey,
                bootId: sessionInfo.bootId,
                sessionId: sessionInfo.sessionId,
                startedAt: nowIso,
                endedAt: nowIso,
                activeSeconds: 0,
                totalWh: 0,
                batteryWh: 0,
                computeWh: 0,
                peakPowerW: 0,
                avgPowerW: 0,
            };
            this._data.sessions.push(existing);
            if (this._data.sessions.length > this._maxSessions)
                this._data.sessions.splice(0, this._data.sessions.length - this._maxSessions);
            this._dirty = true;
            this.flush();
        }
        this._current = existing;
    }

    get current() {
        return this._current;
    }

    get previous() {
        const idx = this._data.sessions.indexOf(this._current);
        if (idx > 0)
            return this._data.sessions[idx - 1];
        return null;
    }

    get sessionCount() {
        return this._data.sessions.length;
    }

    recordSample({elapsedSec, usedPowerW = 0, source = 'compute', nowUs = GLib.get_monotonic_time()}) {
        // Clamp per-tick delta to prevent sleep/suspend downtime from inflating energy totals
        const dt = Math.min(Math.max(0, elapsedSec), 5.0);
        if (dt <= 0)
            return;

        const cur = this._current;
        cur.activeSeconds += dt;
        cur.endedAt = new Date().toISOString();

        if (Number.isFinite(usedPowerW) && usedPowerW > 0) {
            const deltaWh = (usedPowerW * dt) / 3600;
            cur.totalWh += deltaWh;
            if (source === 'battery')
                cur.batteryWh += deltaWh;
            else
                cur.computeWh += deltaWh;
            if (usedPowerW > cur.peakPowerW)
                cur.peakPowerW = usedPowerW;
        }

        cur.avgPowerW = cur.activeSeconds > 0
            ? (cur.totalWh * 3600) / cur.activeSeconds
            : 0;
        this._dirty = true;

        if (this._lastSaveUs === 0 || nowUs - this._lastSaveUs >= 30_000_000) {
            this.flush(nowUs);
        }
    }

    flush(nowUs = GLib.get_monotonic_time()) {
        if (!this._dirty)
            return;
        const onDisk = loadSessionStore(this._storePath);
        if ((onDisk.clearedSeq ?? 0) > this._knownClearedSeq) {
            this._knownClearedSeq = onDisk.clearedSeq;
            this._data.clearedSeq = onDisk.clearedSeq;
            this._data.sessions = [this._current];
        }
        if (saveSessionStore(this._storePath, this._data)) {
            this._dirty = false;
            this._lastSaveUs = nowUs;
        }
    }
}

/**
 * Format duration in minutes compactly (e.g. "3h20m" or "45m").
 *
 * @param {number|null} minutes
 * @returns {string}
 */
export function formatDurationCompact(minutes) {
    if (!Number.isFinite(minutes) || minutes <= 0)
        return '';
    const total = Math.round(minutes);
    const hrs = Math.floor(total / 60);
    const mins = total % 60;
    if (hrs <= 0)
        return `${mins}m`;
    if (mins === 0)
        return `${hrs}h`;
    return `${hrs}h${mins}m`;
}

/**
 * Compute battery power draw (Watts) and remaining time (minutes) from sysfs values.
 *
 * @param {{powerNowUw?: number|null, currentNowUa?: number|null, voltageNowUv?: number|null, energyNowUwh?: number|null, energyFullUwh?: number|null, status?: string|null}} params
 * @returns {{powerW: number|null, timeRemainingMin: number|null}}
 */
export function computeBatteryPower({
    powerNowUw = null,
    currentNowUa = null,
    voltageNowUv = null,
    energyNowUwh = null,
    energyFullUwh = null,
    status = null,
} = {}) {
    let powerW = null;
    if (Number.isFinite(powerNowUw))
        powerW = Math.abs(powerNowUw) / 1_000_000;
    else if (Number.isFinite(currentNowUa) && Number.isFinite(voltageNowUv))
        powerW = (Math.abs(currentNowUa) * Math.abs(voltageNowUv)) / 1_000_000_000_000;

    let timeRemainingMin = null;
    if (powerW !== null && powerW > 0.1 && Number.isFinite(energyNowUwh) && energyNowUwh > 0) {
        if (status === 'Discharging') {
            timeRemainingMin = Math.round(((energyNowUwh / 1_000_000) / powerW) * 60);
        } else if (status === 'Charging' && Number.isFinite(energyFullUwh) && energyFullUwh > energyNowUwh) {
            timeRemainingMin = Math.round((((energyFullUwh - energyNowUwh) / 1_000_000) / powerW) * 60);
        }
    }

    return {powerW, timeRemainingMin};
}

/**
 * Parse nvidia-smi CSV output: "utilization.gpu,memory.used,memory.total,temperature.gpu[,power.draw]".
 *
 * @param {string} text
 * @returns {{pct: number, memUsedMB: number, memTotalMB: number, tempC: number|null, powerW: number|null}|null}
 */
export function parseNvidiaSmiCsv(text) {
    if (!text)
        return null;
    const firstLine = text.split('\n')[0]?.trim();
    if (!firstLine)
        return null;
    const parts = firstLine.split(',').map(p => p.trim());
    if (parts.length < 4)
        return null;

    const pct = Number.parseFloat(parts[0]);
    const memUsedMB = Number.parseFloat(parts[1]);
    const memTotalMB = Number.parseFloat(parts[2]);
    const tempC = Number.parseFloat(parts[3]);
    const powerW = parts.length >= 5 ? Number.parseFloat(parts[4]) : NaN;
    if (!Number.isFinite(pct))
        return null;

    return {
        pct: Math.min(100, Math.max(0, Math.round(pct))),
        memUsedMB: Number.isFinite(memUsedMB) ? memUsedMB : 0,
        memTotalMB: Number.isFinite(memTotalMB) ? memTotalMB : 0,
        tempC: Number.isFinite(tempC) ? Math.round(tempC) : null,
        powerW: Number.isFinite(powerW) ? powerW : null,
    };
}

function listDirChildrenSync(dirPath) {
    try {
        const dir = Gio.File.new_for_path(dirPath);
        const iter = dir.enumerate_children(
            'standard::name',
            Gio.FileQueryInfoFlags.NONE,
            null
        );
        const names = [];
        let info;
        while ((info = iter.next_file(null)) !== null)
            names.push(info.get_name());
        iter.close(null);
        return names;
    } catch {
        return [];
    }
}

function readSmallFileSync(path) {
    try {
        const file = Gio.File.new_for_path(path);
        const [ok, bytes] = file.load_contents(null);
        return ok ? TEXT_DECODER.decode(bytes).trim() : null;
    } catch {
        return null;
    }
}

/**
 * Asynchronous hardware/system telemetry sampler designed to avoid waking
 * runtime-suspended discrete GPUs on hybrid laptops.
 */
export class MetricsMonitor {
    constructor({sessionTracker = null} = {}) {
        this._listeners = new Set();
        this._timerId = 0;
        this._warmTimerId = 0;
        this._cancellable = null;
        this._sampling = false;
        this._nvidiaInFlight = false;
        this._nvidiaCooldownUntilUs = 0;
        this._lastNvidiaQueryUs = 0;
        this._lastNvidiaStats = null;
        this._intervalMs = 500;

        this._prevCpu = null;
        this._prevNet = null;
        this._prevNetTimeUs = 0;
        this._lastPowerTimeUs = 0;
        this._lastSnapshot = null;
        this._sessionTracker = sessionTracker ?? new SessionPowerTracker();
        this._history = {
            cpu: [],
            ram: [],
            gpu: [],
            igpu: [],
            dgpu: [],
            disk: [],
            swap: [],
            netRx: [],
            netTx: [],
            power: [],
        };

        this._hardware = this._discoverHardware();
    }

    _discoverHardware() {
        const hw = {
            cpuTempPath: null,
            amdGpuBusyPath: null,
            amdGpuTempPath: null,
            amdVramUsedPath: null,
            amdVramTotalPath: null,
            apuPowerPath: null,
            nvidiaStatusPath: null,
            nvidiaAlwaysActive: false,
            nvidiaSmiAvailable: Boolean(GLib.find_program_in_path('nvidia-smi')),
            batteryCapacityPath: null,
            batteryStatusPath: null,
            batteryPowerPath: null,
            batteryCurrentPath: null,
            batteryVoltagePath: null,
            batteryEnergyNowPath: null,
            batteryEnergyFullPath: null,
        };

        // Discover hwmon CPU and GPU thermal/power inputs
        const hwmonPriority = {k10temp: 1, coretemp: 1, zenpower: 1, acpitz: 2};
        let bestCpuPriority = 99;

        for (const entry of listDirChildrenSync('/sys/class/hwmon')) {
            const base = `/sys/class/hwmon/${entry}`;
            const name = readSmallFileSync(`${base}/name`);
            if (!name)
                continue;

            const temp1 = `${base}/temp1_input`;
            if (GLib.file_test(temp1, GLib.FileTest.EXISTS)) {
                const prio = hwmonPriority[name];
                if (prio && prio < bestCpuPriority) {
                    bestCpuPriority = prio;
                    hw.cpuTempPath = temp1;
                } else if (name === 'amdgpu' && !hw.amdGpuTempPath) {
                    hw.amdGpuTempPath = temp1;
                }
            }

            if (name === 'amdgpu' && !hw.apuPowerPath) {
                if (GLib.file_test(`${base}/power1_average`, GLib.FileTest.EXISTS))
                    hw.apuPowerPath = `${base}/power1_average`;
                else if (GLib.file_test(`${base}/power1_input`, GLib.FileTest.EXISTS))
                    hw.apuPowerPath = `${base}/power1_input`;
            }
        }

        // Discover DRM GPU endpoints (AMD/Intel sysfs + NVIDIA runtime power status)
        for (const entry of listDirChildrenSync('/sys/class/drm')) {
            if (!/^card\d+$/.test(entry))
                continue;
            const devBase = `/sys/class/drm/${entry}/device`;
            const vendor = readSmallFileSync(`${devBase}/vendor`);
            const busyPath = `${devBase}/gpu_busy_percent`;

            if (GLib.file_test(busyPath, GLib.FileTest.EXISTS) && !hw.amdGpuBusyPath) {
                hw.amdGpuBusyPath = busyPath;
                if (GLib.file_test(`${devBase}/mem_info_vram_used`, GLib.FileTest.EXISTS)) {
                    hw.amdVramUsedPath = `${devBase}/mem_info_vram_used`;
                    hw.amdVramTotalPath = `${devBase}/mem_info_vram_total`;
                }
            } else if (vendor === '0x10de' && !hw.nvidiaStatusPath && !hw.nvidiaAlwaysActive) {
                const statusPath = `${devBase}/power/runtime_status`;
                if (GLib.file_test(statusPath, GLib.FileTest.EXISTS))
                    hw.nvidiaStatusPath = statusPath;
                else
                    hw.nvidiaAlwaysActive = true;
            }
        }

        // Discover laptop battery and power endpoints
        for (const entry of listDirChildrenSync('/sys/class/power_supply')) {
            if (!/^BAT\d+$/.test(entry))
                continue;
            const batBase = `/sys/class/power_supply/${entry}`;
            const capPath = `${batBase}/capacity`;
            if (GLib.file_test(capPath, GLib.FileTest.EXISTS)) {
                hw.batteryCapacityPath = capPath;
                hw.batteryStatusPath = `${batBase}/status`;
                if (GLib.file_test(`${batBase}/power_now`, GLib.FileTest.EXISTS))
                    hw.batteryPowerPath = `${batBase}/power_now`;
                if (GLib.file_test(`${batBase}/current_now`, GLib.FileTest.EXISTS))
                    hw.batteryCurrentPath = `${batBase}/current_now`;
                if (GLib.file_test(`${batBase}/voltage_now`, GLib.FileTest.EXISTS))
                    hw.batteryVoltagePath = `${batBase}/voltage_now`;
                if (GLib.file_test(`${batBase}/energy_now`, GLib.FileTest.EXISTS))
                    hw.batteryEnergyNowPath = `${batBase}/energy_now`;
                if (GLib.file_test(`${batBase}/energy_full`, GLib.FileTest.EXISTS))
                    hw.batteryEnergyFullPath = `${batBase}/energy_full`;
                break;
            }
        }

        return hw;
    }

    get lastSnapshot() {
        return this._lastSnapshot;
    }

    addListener(callback) {
        this._listeners.add(callback);
        if (this._lastSnapshot)
            callback(this._lastSnapshot);
        this._ensureRunning();
    }

    removeListener(callback) {
        this._listeners.delete(callback);
        if (this._listeners.size === 0)
            this.stop();
    }

    setIntervalMs(ms) {
        const clamped = Math.min(5000, Math.max(250, Math.round(ms)));
        if (clamped === this._intervalMs)
            return;
        this._intervalMs = clamped;
        if (this._timerId) {
            GLib.source_remove(this._timerId);
            this._timerId = 0;
            this._ensureRunning();
        }
    }

    setIntervalSeconds(seconds) {
        this.setIntervalMs(seconds * 1000);
    }

    refreshNow() {
        this._sample().catch(() => {});
    }

    _ensureRunning() {
        if (this._listeners.size === 0 || this._timerId)
            return;
        if (!this._cancellable || this._cancellable.is_cancelled())
            this._cancellable = new Gio.Cancellable();

        this._sample().catch(() => {});
        if (!this._prevCpu && !this._warmTimerId) {
            const warmDelay = Math.min(200, Math.max(100, Math.round(this._intervalMs / 2)));
            this._warmTimerId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, warmDelay, () => {
                this._warmTimerId = 0;
                if (this._listeners.size > 0)
                    this._sample().catch(() => {});
                return GLib.SOURCE_REMOVE;
            });
        }
        const onTick = () => {
            if (this._listeners.size === 0) {
                this._timerId = 0;
                return GLib.SOURCE_REMOVE;
            }
            this._sample().catch(() => {});
            return GLib.SOURCE_CONTINUE;
        };
        if (this._intervalMs % 1000 === 0)
            this._timerId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, this._intervalMs / 1000, onTick);
        else
            this._timerId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, this._intervalMs, onTick);
    }

    stop() {
        if (this._warmTimerId) {
            GLib.source_remove(this._warmTimerId);
            this._warmTimerId = 0;
        }
        if (this._timerId) {
            GLib.source_remove(this._timerId);
            this._timerId = 0;
        }
        if (this._cancellable) {
            this._cancellable.cancel();
            this._cancellable = null;
        }
        this._sampling = false;
        this._sessionTracker?.flush();
    }

    destroy() {
        this._listeners.clear();
        this.stop();
        this._sessionTracker?.flush();
    }

    async _sample() {
        if (this._sampling)
            return;
        this._sampling = true;
        const cancellable = this._cancellable;

        try {
            const hw = this._hardware;
            const [
                procStatText,
                memInfoText,
                netDevText,
                cpuTempText,
                amdBusyText,
                amdTempText,
                apuPowerText,
                nvidiaStatusText,
                batCapText,
                batStatusText,
                batPowerText,
                batCurrentText,
                batVoltageText,
                batEnergyNowText,
                batEnergyFullText,
                diskInfo,
            ] = await Promise.all([
                readFileTextAsync('/proc/stat', cancellable),
                readFileTextAsync('/proc/meminfo', cancellable),
                readFileTextAsync('/proc/net/dev', cancellable),
                hw.cpuTempPath ? readFileTextAsync(hw.cpuTempPath, cancellable) : Promise.resolve(null),
                hw.amdGpuBusyPath ? readFileTextAsync(hw.amdGpuBusyPath, cancellable) : Promise.resolve(null),
                hw.amdGpuTempPath ? readFileTextAsync(hw.amdGpuTempPath, cancellable) : Promise.resolve(null),
                hw.apuPowerPath ? readFileTextAsync(hw.apuPowerPath, cancellable) : Promise.resolve(null),
                hw.nvidiaStatusPath ? readFileTextAsync(hw.nvidiaStatusPath, cancellable) : Promise.resolve(null),
                hw.batteryCapacityPath ? readFileTextAsync(hw.batteryCapacityPath, cancellable) : Promise.resolve(null),
                hw.batteryStatusPath ? readFileTextAsync(hw.batteryStatusPath, cancellable) : Promise.resolve(null),
                hw.batteryPowerPath ? readFileTextAsync(hw.batteryPowerPath, cancellable) : Promise.resolve(null),
                hw.batteryCurrentPath ? readFileTextAsync(hw.batteryCurrentPath, cancellable) : Promise.resolve(null),
                hw.batteryVoltagePath ? readFileTextAsync(hw.batteryVoltagePath, cancellable) : Promise.resolve(null),
                hw.batteryEnergyNowPath ? readFileTextAsync(hw.batteryEnergyNowPath, cancellable) : Promise.resolve(null),
                hw.batteryEnergyFullPath ? readFileTextAsync(hw.batteryEnergyFullPath, cancellable) : Promise.resolve(null),
                queryFilesystemUsageAsync('/', cancellable),
            ]);

            if (cancellable?.is_cancelled())
                return;

            // CPU
            const hasCpuBaseline = this._prevCpu !== null;
            const currCpu = parseProcStat(procStatText);
            const cpuPct = hasCpuBaseline
                ? (computeCpuUsage(this._prevCpu, currCpu) ?? 0)
                : 0;
            this._prevCpu = currCpu;

            const cpuTempRaw = cpuTempText ? Number.parseInt(cpuTempText.trim(), 10) : NaN;
            const cpuTempC = Number.isFinite(cpuTempRaw) ? Math.round(cpuTempRaw / 1000) : null;

            // RAM & Swap
            const mem = parseMemInfo(memInfoText);

            // Network rate
            const nowUs = GLib.get_monotonic_time();
            const hasNetBaseline = this._prevNet !== null && this._prevNetTimeUs > 0;
            const currNet = parseNetDev(netDevText);
            let netRxBps = 0;
            let netTxBps = 0;
            if (hasNetBaseline && currNet) {
                const elapsedSec = (nowUs - this._prevNetTimeUs) / 1_000_000;
                if (elapsedSec > 0.05) {
                    netRxBps = Math.max(0, (currNet.rxBytes - this._prevNet.rxBytes) / elapsedSec);
                    netTxBps = Math.max(0, (currNet.txBytes - this._prevNet.txBytes) / elapsedSec);
                }
            }
            this._prevNet = currNet;
            this._prevNetTimeUs = nowUs;

            // AMD / sysfs iGPU
            const igpuRaw = amdBusyText ? Number.parseInt(amdBusyText.trim(), 10) : NaN;
            const igpuPct = Number.isFinite(igpuRaw)
                ? Math.min(100, Math.max(0, igpuRaw))
                : null;
            const igpuTempRaw = amdTempText ? Number.parseInt(amdTempText.trim(), 10) : NaN;
            const igpuTempC = Number.isFinite(igpuTempRaw) ? Math.round(igpuTempRaw / 1000) : null;

            // NVIDIA dGPU (never wake when runtime-suspended; back off if idle so D3cold can engage)
            const dgpuPresent = Boolean((hw.nvidiaStatusPath || hw.nvidiaAlwaysActive) && hw.nvidiaSmiAvailable);
            const nvidiaState = nvidiaStatusText?.trim() ?? '';
            const rawDgpuActive = dgpuPresent && (hw.nvidiaAlwaysActive || nvidiaState === 'active');
            let dgpuStats = null;

            if (!rawDgpuActive) {
                this._nvidiaCooldownUntilUs = 0;
                this._lastNvidiaQueryUs = 0;
                this._lastNvidiaStats = null;
            } else if (nowUs < this._nvidiaCooldownUntilUs) {
                dgpuStats = this._lastNvidiaStats;
            } else if (this._lastNvidiaQueryUs > 0 && nowUs - this._lastNvidiaQueryUs < 1_000_000) {
                dgpuStats = this._lastNvidiaStats;
            } else if (!this._nvidiaInFlight) {
                this._nvidiaInFlight = true;
                this._lastNvidiaQueryUs = nowUs;
                try {
                    const out = await runCommandTextAsync([
                        'nvidia-smi',
                        '--query-gpu=utilization.gpu,memory.used,memory.total,temperature.gpu,power.draw',
                        '--format=csv,noheader,nounits',
                    ], cancellable);
                    dgpuStats = parseNvidiaSmiCsv(out);
                    if (dgpuStats && !hw.nvidiaAlwaysActive &&
                        dgpuStats.pct <= 5 && dgpuStats.memUsedMB < 64) {
                        this._nvidiaCooldownUntilUs = GLib.get_monotonic_time() + 35_000_000;
                        this._lastNvidiaStats = null;
                        dgpuStats = null;
                    } else {
                        this._nvidiaCooldownUntilUs = 0;
                        this._lastNvidiaStats = dgpuStats;
                    }
                } finally {
                    this._nvidiaInFlight = false;
                }
            }

            const dgpuActive = Boolean(rawDgpuActive && dgpuStats !== null);

            if (cancellable?.is_cancelled())
                return;

            // Primary GPU percentage shown on compact dock view
            let gpuPct = 0;
            let gpuTempC = igpuTempC;
            if (dgpuStats) {
                gpuPct = igpuPct !== null ? Math.max(igpuPct, dgpuStats.pct) : dgpuStats.pct;
                if (dgpuStats.pct >= (igpuPct ?? 0) && dgpuStats.tempC !== null)
                    gpuTempC = dgpuStats.tempC;
            } else if (igpuPct !== null) {
                gpuPct = igpuPct;
            }

            // Battery & power calculation
            const batRaw = batCapText ? Number.parseInt(batCapText.trim(), 10) : NaN;
            const batteryPct = Number.isFinite(batRaw)
                ? Math.min(100, Math.max(0, batRaw))
                : null;
            const batteryStatus = batStatusText?.trim() ?? null;

            const parseOptInt = txt => {
                if (!txt)
                    return null;
                const val = Number.parseInt(txt.trim(), 10);
                return Number.isFinite(val) ? val : null;
            };
            const {powerW: batteryPowerW, timeRemainingMin: batteryTimeMin} = computeBatteryPower({
                powerNowUw: parseOptInt(batPowerText),
                currentNowUa: parseOptInt(batCurrentText),
                voltageNowUv: parseOptInt(batVoltageText),
                energyNowUwh: parseOptInt(batEnergyNowText),
                energyFullUwh: parseOptInt(batEnergyFullText),
                status: batteryStatus,
            });

            const apuPowerUw = parseOptInt(apuPowerText);
            const apuPowerW = apuPowerUw !== null ? apuPowerUw / 1_000_000 : null;
            const dgpuPowerW = dgpuActive ? (dgpuStats?.powerW ?? null) : null;
            const computePowerW = (apuPowerW !== null || dgpuPowerW !== null)
                ? (apuPowerW ?? 0) + (dgpuPowerW ?? 0)
                : null;

            let systemPowerW = null;
            let powerEstimated = false;
            if (batteryPowerW !== null && batteryPowerW > 0.1) {
                systemPowerW = batteryPowerW;
            } else if (computePowerW !== null) {
                systemPowerW = computePowerW;
                powerEstimated = true;
            } else if (batteryPowerW !== null) {
                systemPowerW = batteryPowerW;
            }

            // Integrate active computer power usage (Wh) into current session record
            const sampleNowUs = GLib.get_monotonic_time();
            if (this._lastPowerTimeUs > 0) {
                const powerElapsedSec = (sampleNowUs - this._lastPowerTimeUs) / 1_000_000;
                const isDischarging = batteryStatus === 'Discharging' && batteryPowerW !== null && batteryPowerW > 0;
                const usedPowerW = isDischarging ? batteryPowerW : (computePowerW ?? 0);
                const powerSource = isDischarging ? 'battery' : 'compute';
                this._sessionTracker.recordSample({
                    elapsedSec: powerElapsedSec,
                    usedPowerW,
                    source: powerSource,
                    nowUs: sampleNowUs,
                });
            }
            this._lastPowerTimeUs = sampleNowUs;

            const ramPct = mem?.ramPct ?? 0;
            const swapPct = mem?.swapPct ?? null;
            const dgpuPct = dgpuStats?.pct ?? (dgpuPresent ? 0 : null);
            const diskPct = diskInfo?.pct ?? null;
            const graphPowerW = systemPowerW ?? 0;

            if (hasCpuBaseline)
                pushHistoryValue(this._history.cpu, cpuPct);
            pushHistoryValue(this._history.ram, ramPct);
            pushHistoryValue(this._history.gpu, gpuPct);
            if (igpuPct !== null)
                pushHistoryValue(this._history.igpu, igpuPct);
            if (dgpuPresent)
                pushHistoryValue(this._history.dgpu, dgpuActive ? (dgpuPct ?? 0) : 0);
            if (diskPct !== null)
                pushHistoryValue(this._history.disk, diskPct);
            if (swapPct !== null)
                pushHistoryValue(this._history.swap, swapPct);
            if (hasNetBaseline) {
                pushHistoryValue(this._history.netRx, netRxBps);
                pushHistoryValue(this._history.netTx, netTxBps);
            }
            if (systemPowerW !== null)
                pushHistoryValue(this._history.power, graphPowerW);

            const curSession = this._sessionTracker.current;
            const prevSession = this._sessionTracker.previous;

            const snapshot = {
                cpuPct,
                cpuTempC,
                ramPct,
                ramUsedGiB: mem?.ramUsedGiB ?? 0,
                ramTotalGiB: mem?.ramTotalGiB ?? 0,
                swapPct,
                swapUsedGiB: mem?.swapUsedGiB ?? 0,
                swapTotalGiB: mem?.swapTotalGiB ?? 0,
                gpuPct,
                gpuTempC,
                igpuPct,
                igpuTempC,
                dgpuPresent,
                dgpuActive,
                dgpuPct,
                dgpuMemUsedMB: dgpuStats?.memUsedMB ?? null,
                dgpuMemTotalMB: dgpuStats?.memTotalMB ?? null,
                dgpuTempC: dgpuStats?.tempC ?? null,
                dgpuPowerW,
                diskPct,
                diskUsedGiB: diskInfo ? diskInfo.usedBytes / (1024 ** 3) : 0,
                diskTotalGiB: diskInfo ? diskInfo.totalBytes / (1024 ** 3) : 0,
                netRxBps,
                netTxBps,
                batteryPct,
                batteryStatus,
                batteryPowerW,
                batteryTimeMin,
                systemPowerW,
                powerEstimated,
                sessionTotalWh: curSession.totalWh,
                sessionAvgW: curSession.avgPowerW,
                sessionPeakW: curSession.peakPowerW,
                sessionActiveSec: curSession.activeSeconds,
                previousSessionWh: prevSession?.totalWh ?? null,
                previousSessionSec: prevSession?.activeSeconds ?? null,
                sessionCount: this._sessionTracker.sessionCount,
                history: {
                    cpu: this._history.cpu.slice(),
                    ram: this._history.ram.slice(),
                    gpu: this._history.gpu.slice(),
                    igpu: this._history.igpu.slice(),
                    dgpu: this._history.dgpu.slice(),
                    disk: this._history.disk.slice(),
                    swap: this._history.swap.slice(),
                    netRx: this._history.netRx.slice(),
                    netTx: this._history.netTx.slice(),
                    power: this._history.power.slice(),
                },
            };

            this._lastSnapshot = snapshot;
            for (const listener of this._listeners)
                listener(snapshot);
        } finally {
            this._sampling = false;
        }
    }
}
