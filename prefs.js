import Adw from 'gi://Adw';
import Gio from 'gi://Gio';
import Gtk from 'gi://Gtk';

import {ExtensionPreferences} from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';

import {
    clearSessionHistory,
    detectSystemSessionId,
    formatEnergyCompact,
    formatPowerCompact,
    formatSecondsDuration,
    getSessionStorePath,
    loadSessionStore,
} from './metrics.js';

function formatSessionTimestamp(isoStr) {
    if (!isoStr)
        return 'Unknown';
    const d = new Date(isoStr);
    if (Number.isNaN(d.getTime()))
        return isoStr;
    return d.toLocaleString(undefined, {
        month: 'short',
        day: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
    });
}

export default class DockStatsPreferences extends ExtensionPreferences {
    fillPreferencesWindow(window) {
        const settings = this.getSettings();

        const generalPage = new Adw.PreferencesPage({
            title: 'Display',
            icon_name: 'utilities-system-monitor-symbolic',
        });

        const generalGroup = new Adw.PreferencesGroup({
            title: 'Display and Sampling',
            description: 'Configure the minimal system monitor embedded in the Ubuntu Dock.',
        });

        const expandedRow = new Adw.SwitchRow({
            title: 'Extend Stats Panel',
            subtitle: 'Show detailed metrics (Temps, Disk, Network, Power, dGPU) inside the dock.',
        });
        settings.bind('expanded', expandedRow, 'active', Gio.SettingsBindFlags.DEFAULT);
        generalGroup.add(expandedRow);

        const graphsRow = new Adw.SwitchRow({
            title: 'Show Usage Graphs',
            subtitle: 'Display rolling history sparkline graphs below each metric instead of flat bars.',
        });
        settings.bind('show-graphs', graphsRow, 'active', Gio.SettingsBindFlags.DEFAULT);
        generalGroup.add(graphsRow);

        const intervalRow = new Adw.SpinRow({
            title: 'Refresh Interval (ms)',
            subtitle: 'Sampling interval in milliseconds (500 ms = 2 updates/sec).',
            adjustment: new Gtk.Adjustment({
                lower: 250,
                upper: 5000,
                step_increment: 250,
                page_increment: 500,
                value: settings.get_int('refresh-interval-ms'),
            }),
        });
        settings.bind('refresh-interval-ms', intervalRow, 'value', Gio.SettingsBindFlags.DEFAULT);
        generalGroup.add(intervalRow);

        generalPage.add(generalGroup);

        const metricsGroup = new Adw.PreferencesGroup({
            title: 'Extended Metrics',
            description: 'Choose which additional telemetry rows appear when the arrow is extended.',
        });

        const switches = [
            ['show-cpu-temp', 'CPU and GPU Temperatures', 'Show sensor temperatures below usage percentages'],
            ['show-disk', 'Root Disk Usage (/)', 'Show storage utilization percentage and used/total capacity'],
            ['show-net', 'Network Throughput', 'Show live download and upload rates'],
            ['show-battery', 'Battery and Power Usage', 'Show battery level, live power graph (W), and session total (Wh)'],
            ['show-swap', 'Swap Memory', 'Show swap usage percentage when swap space is configured'],
        ];

        for (const [key, title, subtitle] of switches) {
            const row = new Adw.SwitchRow({title, subtitle});
            settings.bind(key, row, 'active', Gio.SettingsBindFlags.DEFAULT);
            metricsGroup.add(row);
        }

        generalPage.add(metricsGroup);
        window.add(generalPage);

        // Second tab: Per-Session Power Records
        const powerPage = new Adw.PreferencesPage({
            title: 'Power Sessions',
            icon_name: 'battery-level-100-symbolic',
        });

        const storePath = getSessionStorePath();
        const {sessionKey} = detectSystemSessionId();

        const actionsGroup = new Adw.PreferencesGroup({
            title: 'Session Energy Tracking',
            description: 'Tracks cumulative active energy used (Wh) per computer boot/login session.',
        });

        const recordsGroup = new Adw.PreferencesGroup({
            title: 'Recorded Sessions',
        });

        let dynamicRows = [];
        const rebuildRecords = () => {
            for (const r of dynamicRows)
                recordsGroup.remove(r);
            dynamicRows = [];

            const store = loadSessionStore(storePath);
            const list = [...store.sessions].reverse();
            if (list.length === 0) {
                const emptyRow = new Adw.ActionRow({
                    title: 'No sessions recorded yet',
                    subtitle: 'Energy totals are saved automatically while Dock Stats is active.',
                });
                recordsGroup.add(emptyRow);
                dynamicRows.push(emptyRow);
                return;
            }

            for (const sess of list) {
                const isCurrent = sess.id === sessionKey;
                const titlePrefix = isCurrent ? 'Current Session' : formatSessionTimestamp(sess.startedAt);
                const dur = formatSecondsDuration(sess.activeSeconds ?? 0);
                const avg = formatPowerCompact(sess.avgPowerW ?? 0);
                const peak = formatPowerCompact(sess.peakPowerW ?? 0);
                const batt = formatEnergyCompact(sess.batteryWh ?? 0);
                const comp = formatEnergyCompact(sess.computeWh ?? 0);

                const row = new Adw.ActionRow({
                    title: `${titlePrefix} — ${formatEnergyCompact(sess.totalWh ?? 0)}`,
                    subtitle: `Active ${dur} · Avg ${avg} · Peak ${peak} (Batt ${batt}, Compute ${comp})`,
                });
                if (isCurrent) {
                    const badge = new Gtk.Label({
                        label: 'ACTIVE',
                        css_classes: ['accent', 'caption-heading'],
                        valign: Gtk.Align.CENTER,
                    });
                    row.add_suffix(badge);
                }
                recordsGroup.add(row);
                dynamicRows.push(row);
            }
        };

        const controlsRow = new Adw.ActionRow({
            title: 'Manage Session Records',
            subtitle: storePath,
        });

        const refreshBtn = new Gtk.Button({
            label: 'Refresh',
            valign: Gtk.Align.CENTER,
        });
        refreshBtn.connect('clicked', () => rebuildRecords());

        const clearBtn = new Gtk.Button({
            label: 'Clear Past',
            valign: Gtk.Align.CENTER,
            css_classes: ['destructive-action'],
        });
        clearBtn.connect('clicked', () => {
            clearSessionHistory(storePath, sessionKey);
            rebuildRecords();
        });

        controlsRow.add_suffix(refreshBtn);
        controlsRow.add_suffix(clearBtn);
        actionsGroup.add(controlsRow);

        powerPage.add(actionsGroup);
        powerPage.add(recordsGroup);
        window.add(powerPage);

        rebuildRecords();
    }
}
