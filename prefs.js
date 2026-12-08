import Adw from 'gi://Adw';
import Gio from 'gi://Gio';
import Gtk from 'gi://Gtk';

import {ExtensionPreferences} from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';

export default class DockStatsPreferences extends ExtensionPreferences {
    fillPreferencesWindow(window) {
        const settings = this.getSettings();

        const page = new Adw.PreferencesPage({
            title: 'Dock Stats',
            icon_name: 'utilities-system-monitor-symbolic',
        });

        const generalGroup = new Adw.PreferencesGroup({
            title: 'Display and Sampling',
            description: 'Configure the minimal system monitor embedded in the Ubuntu Dock.',
        });

        const expandedRow = new Adw.SwitchRow({
            title: 'Extend Stats Panel',
            subtitle: 'Show detailed metrics (Temps, Disk, Network, Battery, dGPU) inside the dock.',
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

        page.add(generalGroup);

        const metricsGroup = new Adw.PreferencesGroup({
            title: 'Extended Metrics',
            description: 'Choose which additional telemetry rows appear when the arrow is extended.',
        });

        const switches = [
            ['show-cpu-temp', 'CPU and GPU Temperatures', 'Show sensor temperatures below usage percentages'],
            ['show-disk', 'Root Disk Usage (/)', 'Show storage utilization percentage and used/total capacity'],
            ['show-net', 'Network Throughput', 'Show live download and upload rates'],
            ['show-battery', 'Battery and Power Usage', 'Show battery level and live power calculation (W) when present'],
            ['show-swap', 'Swap Memory', 'Show swap usage percentage when swap space is configured'],
        ];

        for (const [key, title, subtitle] of switches) {
            const row = new Adw.SwitchRow({title, subtitle});
            settings.bind(key, row, 'active', Gio.SettingsBindFlags.DEFAULT);
            metricsGroup.add(row);
        }

        page.add(metricsGroup);
        window.add(page);
    }
}
