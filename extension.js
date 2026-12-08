import GLib from 'gi://GLib';

import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import {DockStatsWidget} from './dockWidget.js';
import {MetricsMonitor} from './metrics.js';

export default class DockStatsExtension extends Extension {
    enable() {
        this._settings = this.getSettings();
        this._monitor = new MetricsMonitor();
        this._monitor.setIntervalSeconds(this._settings.get_int('refresh-interval'));

        this._widgets = new Map();
        this._pendingScanId = 0;

        this._intervalChangedId = this._settings.connect('changed::refresh-interval', () => {
            this._monitor?.setIntervalSeconds(this._settings.get_int('refresh-interval'));
        });

        this._uiChildAddedId = Main.uiGroup.connect('child-added', (_parent, actor) => {
            if (actor?.name === 'dashtodockContainer')
                this._attachToDock(actor);
        });

        this._extStateId = Main.extensionManager.connect('extension-state-changed', () => {
            this._scheduleScan();
        });

        this._scanDocks();
    }

    _scheduleScan() {
        if (this._pendingScanId)
            return;
        this._pendingScanId = GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
            this._pendingScanId = 0;
            this._scanDocks();
            return GLib.SOURCE_REMOVE;
        });
    }

    _scanDocks() {
        if (!this._monitor || !this._settings)
            return;
        for (const actor of Main.uiGroup.get_children()) {
            if (actor?.name === 'dashtodockContainer')
                this._attachToDock(actor);
        }
    }

    _attachToDock(dockContainer) {
        if (!dockContainer || this._widgets.has(dockContainer))
            return;
        if (!dockContainer.dash?._dashContainer) {
            this._scheduleScan();
            return;
        }

        const widget = new DockStatsWidget({
            dockContainer,
            settings: this._settings,
            monitor: this._monitor,
            onOpenPrefs: () => this.openPreferences(),
        });

        const dockDestroyId = dockContainer.connect('destroy', () => {
            const entry = this._widgets.get(dockContainer);
            if (!entry)
                return;
            this._widgets.delete(dockContainer);
            entry.widget.destroy();
        });

        const widgetDestroyId = widget.connect('destroy', () => {
            const entry = this._widgets.get(dockContainer);
            if (!entry)
                return;
            this._widgets.delete(dockContainer);
            try {
                dockContainer.disconnect(entry.dockDestroyId);
            } catch {
                // ignore if dock already destroyed
            }
        });

        this._widgets.set(dockContainer, {widget, dockDestroyId, widgetDestroyId});
    }

    disable() {
        if (this._pendingScanId) {
            GLib.source_remove(this._pendingScanId);
            this._pendingScanId = 0;
        }

        if (this._uiChildAddedId) {
            Main.uiGroup.disconnect(this._uiChildAddedId);
            this._uiChildAddedId = 0;
        }

        if (this._extStateId) {
            Main.extensionManager.disconnect(this._extStateId);
            this._extStateId = 0;
        }

        if (this._intervalChangedId && this._settings) {
            this._settings.disconnect(this._intervalChangedId);
            this._intervalChangedId = 0;
        }

        if (this._widgets) {
            for (const [dockContainer, entry] of [...this._widgets.entries()]) {
                this._widgets.delete(dockContainer);
                try {
                    dockContainer.disconnect(entry.dockDestroyId);
                } catch {
                    // ignore
                }
                try {
                    entry.widget.disconnect(entry.widgetDestroyId);
                } catch {
                    // ignore
                }
                entry.widget.destroy();
            }
            this._widgets.clear();
            this._widgets = null;
        }

        if (this._monitor) {
            this._monitor.destroy();
            this._monitor = null;
        }

        this._settings = null;
    }
}
