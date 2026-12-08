import Cairo from 'gi://cairo';
import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Shell from 'gi://Shell';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';

import {
    MAX_HISTORY,
    formatDurationCompact,
    formatEnergyCompact,
    formatGiBPairCompact,
    formatPowerCompact,
    formatRateCompact,
    formatSecondsDuration,
} from './metrics.js';

const TOOLTIP_DELAY_MS = 180;

function levelClassForPercent(pct) {
    if (pct === null || pct === undefined)
        return 'level-idle';
    if (pct >= 80)
        return 'level-high';
    if (pct >= 55)
        return 'level-mid';
    return 'level-low';
}

function updateLevelClasses(actor, levelClass) {
    for (const cls of ['level-low', 'level-mid', 'level-high', 'level-idle']) {
        if (cls === levelClass)
            actor.add_style_class_name(cls);
        else
            actor.remove_style_class_name(cls);
    }
}

function drawRoundedRect(cr, x, y, w, h, r) {
    if (w <= 0 || h <= 0)
        return;
    const radius = Math.min(r, w / 2, h / 2);
    cr.newPath();
    cr.arc(x + w - radius, y + radius, radius, -Math.PI / 2, 0);
    cr.arc(x + w - radius, y + h - radius, radius, 0, Math.PI / 2);
    cr.arc(x + radius, y + h - radius, radius, Math.PI / 2, Math.PI);
    cr.arc(x + radius, y + radius, radius, Math.PI, (3 * Math.PI) / 2);
    cr.closePath();
}

function fillRgbaForLevel(levelClass) {
    switch (levelClass) {
    case 'level-high':
        return [0.941, 0.431, 0.431, 0.95]; // #f06e6e
    case 'level-mid':
        return [0.941, 0.702, 0.369, 0.95]; // #f0b35e
    case 'level-idle':
        return [0.75, 0.78, 0.82, 0.30];
    case 'level-low':
    default:
        return [0.404, 0.831, 0.769, 0.95]; // #67d4c4
    }
}

/**
 * Single compact metric row: label + tabular value + Task-Manager-style sparkline graph (or flat bar) + optional sub-detail.
 */
const StatMetricRow = GObject.registerClass(
class StatMetricRow extends St.BoxLayout {
    _init({
        label,
        showBar = true,
        showGraph = true,
        allowGraph = true,
        compact = false,
        graphColor = [0.404, 0.831, 0.769],
        secondaryColor = null,
    }) {
        super._init({
            style_class: compact ? 'dock-stats-row compact' : 'dock-stats-row',
            vertical: true,
            x_expand: true,
            y_expand: false,
        });

        this._showBar = showBar;
        this._showGraph = showGraph;
        this._allowGraph = allowGraph;
        this._compact = compact;
        this._graphColor = graphColor;
        this._secondaryColor = secondaryColor;
        this._pct = 0;
        this._history = [];
        this._secondaryHistory = null;
        this._maxValue = 100;
        this._idle = false;
        this._levelClass = 'level-low';
        this._lightDock = false;

        this._topLine = new St.BoxLayout({
            style_class: 'dock-stats-row-top',
            vertical: false,
            x_expand: true,
        });

        this._nameLabel = new St.Label({
            text: label,
            style_class: 'dock-stats-key',
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._spacer = new St.Widget({x_expand: true});
        this._badgeLabel = new St.Label({
            text: '',
            style_class: 'dock-stats-badge',
            y_align: Clutter.ActorAlign.CENTER,
            visible: false,
        });

        this._topLine.add_child(this._nameLabel);
        this._topLine.add_child(this._spacer);
        this._topLine.add_child(this._badgeLabel);
        this.add_child(this._topLine);

        this._valueLabel = new St.Label({
            text: '--',
            style_class: 'dock-stats-val',
            x_align: Clutter.ActorAlign.START,
        });
        this.add_child(this._valueLabel);

        this._visualArea = new St.DrawingArea({
            style_class: 'dock-stats-bar-area',
            x_expand: true,
            height: this._desiredVisualHeight(),
            visible: this._isVisualVisible(),
        });
        this._visualArea.connect('repaint', area => this._repaintVisual(area));
        this.add_child(this._visualArea);

        this._subLabel = new St.Label({
            text: '',
            style_class: 'dock-stats-sub',
            x_align: Clutter.ActorAlign.START,
            visible: false,
        });
        this.add_child(this._subLabel);
    }

    _isVisualVisible() {
        return this._allowGraph ? (this._showGraph || this._showBar) : this._showBar;
    }

    _desiredVisualHeight() {
        if (this._allowGraph && this._showGraph)
            return this._compact ? 14 : 18;
        return this._compact ? 4 : 5;
    }

    setCompactMode(compact) {
        this._compact = compact;
        if (compact)
            this.add_style_class_name('compact');
        else
            this.remove_style_class_name('compact');
        this._syncVisualGeometry();
    }

    setShowGraph(showGraph) {
        if (this._showGraph === showGraph)
            return;
        this._showGraph = showGraph;
        this._syncVisualGeometry();
    }

    _syncVisualGeometry() {
        if (!this._visualArea)
            return;
        this._visualArea.height = this._desiredVisualHeight();
        this._visualArea.visible = this._isVisualVisible();
        this._visualArea.queue_repaint();
    }

    setLightDock(lightDock) {
        if (this._lightDock === lightDock)
            return;
        this._lightDock = lightDock;
        this._visualArea?.queue_repaint();
    }

    setMetric({
        label = null,
        badgeText = null,
        valueText,
        pct = null,
        levelOverride = null,
        history = null,
        secondaryHistory = null,
        maxValue = 100,
        subText = null,
        idle = false,
        isNet = false,
    }) {
        if (label !== null)
            this._nameLabel.text = label;

        if (badgeText) {
            this._badgeLabel.text = badgeText;
            this._badgeLabel.visible = true;
        } else {
            this._badgeLabel.visible = false;
        }

        this._valueLabel.text = valueText;
        if (isNet)
            this._valueLabel.add_style_class_name('net');
        else
            this._valueLabel.remove_style_class_name('net');

        const lvl = idle ? 'level-idle' : (levelOverride ?? levelClassForPercent(pct));
        this._levelClass = lvl;
        this._idle = idle;
        updateLevelClasses(this._valueLabel, lvl);

        this._pct = pct ?? 0;
        this._history = history ?? (pct !== null ? [pct] : []);
        this._secondaryHistory = secondaryHistory;
        this._maxValue = maxValue > 0 ? maxValue : 100;
        if (this._visualArea && this._visualArea.visible)
            this._visualArea.queue_repaint();

        if (subText) {
            this._subLabel.text = subText;
            this._subLabel.visible = true;
        } else {
            this._subLabel.visible = false;
        }
    }

    _repaintVisual(area) {
        const cr = area.get_context();
        const [width, height] = area.get_surface_size();
        cr.setOperator(Cairo.Operator.CLEAR);
        cr.paint();
        cr.setOperator(Cairo.Operator.OVER);

        if (this._allowGraph && this._showGraph)
            this._paintSparkGraph(cr, width, height);
        else
            this._paintProgressBar(cr, width, height);

        cr.$dispose();
    }

    _paintProgressBar(cr, width, height) {
        const barH = Math.min(4, height);
        const y = (height - barH) / 2;
        const r = barH / 2;

        if (this._lightDock)
            cr.setSourceRGBA(0, 0, 0, 0.13);
        else
            cr.setSourceRGBA(1, 1, 1, 0.13);
        drawRoundedRect(cr, 0, y, width, barH, r);
        cr.fill();

        const clamped = Math.min(100, Math.max(0, this._pct));
        if (clamped > 0) {
            const fillW = Math.max(barH, (width * clamped) / 100);
            const [red, green, blue, alpha] = fillRgbaForLevel(this._levelClass);
            cr.setSourceRGBA(red, green, blue, alpha);
            drawRoundedRect(cr, 0, y, fillW, barH, r);
            cr.fill();
        }
    }

    _paintSparkGraph(cr, width, height) {
        if (width < 4 || height < 4)
            return;

        const [red, green, blue] = this._graphColor;

        // Inset graph container
        if (this._lightDock)
            cr.setSourceRGBA(1, 1, 1, 0.35);
        else
            cr.setSourceRGBA(0, 0, 0, 0.28);
        drawRoundedRect(cr, 0, 0, width, height, 3);
        cr.fill();

        cr.save();
        drawRoundedRect(cr, 0.5, 0.5, width - 1, height - 1, 2.5);
        cr.clip();

        // Subtle center horizontal reference line
        cr.setSourceRGBA(red, green, blue, this._idle ? 0.08 : 0.14);
        cr.setLineWidth(0.75);
        cr.moveTo(0, height * 0.5);
        cr.lineTo(width, height * 0.5);
        cr.stroke();

        const series = this._history;
        const n = series?.length ?? 0;
        const innerX = 1;
        const innerW = Math.max(1, width - 2);
        const topPad = 2;
        const botPad = 1.5;
        const innerH = Math.max(1, height - topPad - botPad);
        const maxSlots = Math.max(2, MAX_HISTORY);
        const stepX = innerW / (maxSlots - 1);

        if (n > 0 && !this._idle) {
            const startSlot = Math.max(0, maxSlots - n);
            const pts = [];
            for (let i = 0; i < n; i++) {
                const norm = Math.min(1, Math.max(0, series[i] / this._maxValue));
                pts.push([
                    innerX + (startSlot + i) * stepX,
                    topPad + innerH * (1 - norm),
                ]);
            }
            if (pts.length === 1)
                pts.unshift([Math.max(innerX, pts[0][0] - stepX), pts[0][1]]);

            // Semi-transparent area fill
            const baseY = height - 0.5;
            cr.newPath();
            cr.moveTo(pts[0][0], baseY);
            for (const [px, py] of pts)
                cr.lineTo(px, py);
            cr.lineTo(pts[pts.length - 1][0], baseY);
            cr.closePath();
            cr.setSourceRGBA(red, green, blue, this._lightDock ? 0.26 : 0.32);
            cr.fill();

            // Crisp top trace
            cr.newPath();
            cr.moveTo(pts[0][0], pts[0][1]);
            for (let i = 1; i < pts.length; i++)
                cr.lineTo(pts[i][0], pts[i][1]);
            cr.setSourceRGBA(red, green, blue, 0.96);
            cr.setLineWidth(1.25);
            cr.setLineJoin(Cairo.LineJoin.ROUND);
            cr.stroke();

            // Optional secondary dashed trace (e.g. Network Upload TX)
            const sec = this._secondaryHistory;
            if (sec && sec.length > 0 && this._secondaryColor) {
                const [sr, sg, sb] = this._secondaryColor;
                const sStartSlot = Math.max(0, maxSlots - sec.length);
                const sPts = [];
                for (let i = 0; i < sec.length; i++) {
                    const norm = Math.min(1, Math.max(0, sec[i] / this._maxValue));
                    sPts.push([
                        innerX + (sStartSlot + i) * stepX,
                        topPad + innerH * (1 - norm),
                    ]);
                }
                if (sPts.length === 1)
                    sPts.unshift([Math.max(innerX, sPts[0][0] - stepX), sPts[0][1]]);

                cr.save();
                cr.setDash([2, 1.5], 0);
                cr.newPath();
                cr.moveTo(sPts[0][0], sPts[0][1]);
                for (let i = 1; i < sPts.length; i++)
                    cr.lineTo(sPts[i][0], sPts[i][1]);
                cr.setSourceRGBA(sr, sg, sb, 0.85);
                cr.setLineWidth(1.0);
                cr.stroke();
                cr.restore();
            }
        }
        cr.restore();

        // Tinted border frame
        cr.setSourceRGBA(red, green, blue, this._idle ? 0.20 : 0.42);
        drawRoundedRect(cr, 0.5, 0.5, width - 1, height - 1, 2.5);
        cr.setLineWidth(1);
        cr.stroke();
    }
});

/**
 * Light minimal stats widget embedded directly inside Ubuntu Dock's dash container.
 */
export const DockStatsWidget = GObject.registerClass(
class DockStatsWidget extends St.BoxLayout {
    _init({dockContainer, settings, monitor, onOpenPrefs}) {
        const position = dockContainer.position ?? St.Side.LEFT;
        const isHorizontal = Boolean(dockContainer.isHorizontal);

        super._init({
            name: 'dockStatsWidget',
            style_class: 'dock-stats-root',
            vertical: !isHorizontal,
            reactive: true,
            track_hover: true,
            x_expand: false,
            y_expand: false,
            x_align: isHorizontal ? Clutter.ActorAlign.START : Clutter.ActorAlign.CENTER,
            y_align: isHorizontal ? Clutter.ActorAlign.CENTER : Clutter.ActorAlign.END,
        });

        this._dockContainer = dockContainer;
        this._dash = dockContainer.dash;
        this._dashContainer = dockContainer.dash?._dashContainer ?? null;
        this._position = position;
        this._isHorizontal = isHorizontal;
        this._settings = settings;
        this._monitor = monitor;
        this._onOpenPrefs = onOpenPrefs;
        this._expanded = this._settings.get_boolean('expanded');
        this._destroyed = false;
        this._reordering = false;
        this._tooltipTimeoutId = 0;
        this._latestSnapshot = null;

        this.add_style_class_name(isHorizontal ? 'horizontal' : 'vertical');
        this._applyExpandedClass();

        // Subtle divider separating app icons above from the dock stats pill
        this._topDivider = new St.Widget({
            style_class: 'dock-stats-divider',
            x_expand: !isHorizontal,
            y_expand: isHorizontal,
        });

        // Main card surface
        this._card = new St.BoxLayout({
            style_class: 'dock-stats-card',
            vertical: !isHorizontal,
            x_expand: false,
            y_expand: false,
            reactive: true,
            track_hover: true,
        });

        // Arrow button to extend or minimize stats
        this._arrowIcon = new St.Icon({
            style_class: 'dock-stats-arrow-icon',
            icon_size: 16,
        });
        this._arrowButton = new St.Button({
            style_class: 'dock-stats-arrow-btn',
            child: this._arrowIcon,
            reactive: true,
            can_focus: true,
            track_hover: true,
            x_expand: !isHorizontal,
            y_expand: isHorizontal,
        });
        this._arrowButton.connect('clicked', () => this._toggleExpanded());
        this._card.add_child(this._arrowButton);

        // Primary core rows (always visible in dock: CPU, RAM, GPU)
        this._coreBox = new St.BoxLayout({
            style_class: 'dock-stats-group',
            vertical: !isHorizontal,
            x_expand: !isHorizontal,
            y_expand: isHorizontal,
        });

        const showGraphs = this._settings.get_boolean('show-graphs');

        this._cpuRow = new StatMetricRow({
            label: 'CPU',
            showBar: true,
            showGraph: showGraphs,
            compact: isHorizontal,
            graphColor: [0.18, 0.80, 0.96],
        });
        this._ramRow = new StatMetricRow({
            label: 'RAM',
            showBar: true,
            showGraph: showGraphs,
            compact: isHorizontal,
            graphColor: [0.55, 0.56, 0.98],
        });
        this._gpuRow = new StatMetricRow({
            label: 'GPU',
            showBar: true,
            showGraph: showGraphs,
            compact: isHorizontal,
            graphColor: [0.75, 0.52, 0.98],
        });

        this._coreBox.add_child(this._cpuRow);
        this._coreBox.add_child(this._ramRow);
        this._coreBox.add_child(this._gpuRow);
        this._card.add_child(this._coreBox);

        // Extended rows (revealed on extend)
        this._extraDivider = new St.Widget({
            style_class: 'dock-stats-inner-sep',
            x_expand: !isHorizontal,
            y_expand: isHorizontal,
            visible: this._expanded,
        });
        this._card.add_child(this._extraDivider);

        this._extraBox = new St.BoxLayout({
            style_class: 'dock-stats-group extra',
            vertical: !isHorizontal,
            x_expand: !isHorizontal,
            y_expand: isHorizontal,
            visible: this._expanded,
        });

        this._dgpuRow = new StatMetricRow({
            label: 'RTX',
            showBar: true,
            showGraph: showGraphs,
            compact: isHorizontal,
            graphColor: [0.98, 0.58, 0.28],
        });
        this._diskRow = new StatMetricRow({
            label: 'DSK',
            showBar: true,
            showGraph: showGraphs,
            compact: isHorizontal,
            graphColor: [0.22, 0.82, 0.62],
        });
        this._swapRow = new StatMetricRow({
            label: 'SWP',
            showBar: true,
            showGraph: showGraphs,
            compact: isHorizontal,
            graphColor: [0.58, 0.69, 0.84],
        });
        this._netRow = new StatMetricRow({
            label: 'NET',
            showBar: false,
            showGraph: showGraphs,
            compact: isHorizontal,
            graphColor: [0.95, 0.45, 0.72],
            secondaryColor: [0.52, 0.78, 0.98],
        });
        this._batRow = new StatMetricRow({
            label: 'BAT',
            showBar: false,
            showGraph: showGraphs,
            compact: isHorizontal,
            graphColor: [0.98, 0.76, 0.25],
        });

        this._dgpuRow.visible = false;
        this._swapRow.visible = false;
        this._batRow.visible = false;

        this._extraBox.add_child(this._dgpuRow);
        this._extraBox.add_child(this._diskRow);
        this._extraBox.add_child(this._swapRow);
        this._extraBox.add_child(this._netRow);
        this._extraBox.add_child(this._batRow);
        this._card.add_child(this._extraBox);

        this.add_child(this._topDivider);
        this.add_child(this._card);

        // Clicking body in minimized mode also extends; right-click anywhere opens menu
        this._card.connect('button-press-event', (_actor, event) => {
            const button = event.get_button();
            if (button === 3) {
                this._openMenu();
                return Clutter.EVENT_STOP;
            }
            if (button === 2) {
                this._openSystemMonitor();
                return Clutter.EVENT_STOP;
            }
            if (button === 1 && !this._expanded) {
                this._toggleExpanded();
                return Clutter.EVENT_STOP;
            }
            return Clutter.EVENT_PROPAGATE;
        });

        // Floating tooltip (added directly to uiGroup with reactive=false so it never steals clicks)
        this._tooltip = new St.Label({
            style_class: 'dash-label dock-stats-tooltip',
            text: '',
            visible: false,
            reactive: false,
        });
        this._tooltip.hide();
        Main.uiGroup.add_child(this._tooltip);

        this.connect('notify::hover', () => this._onHoverChanged());

        // Right-click popup menu
        this._buildContextMenu();

        // Bind settings & dock signals
        this._settingsIds = [
            this._settings.connect('changed::expanded', () => this._syncExpandedState()),
            this._settings.connect('changed::show-graphs', () => this._syncShowGraphs()),
            this._settings.connect('changed::show-cpu-temp', () => this._renderSnapshot()),
            this._settings.connect('changed::show-disk', () => this._renderSnapshot()),
            this._settings.connect('changed::show-net', () => this._renderSnapshot()),
            this._settings.connect('changed::show-battery', () => this._renderSnapshot()),
            this._settings.connect('changed::show-swap', () => this._renderSnapshot()),
        ];

        this._dashSignals = [];
        try {
            this._dockSettings = new Gio.Settings({schema_id: 'org.gnome.shell.extensions.dash-to-dock'});
            for (const key of ['show-apps-at-top', 'show-apps-always-in-the-edge', 'show-show-apps-button']) {
                this._dashSignals.push(
                    this._dockSettings.connect(`changed::${key}`, () => this._queueOrderSync())
                );
            }
        } catch {
            this._dockSettings = null;
        }

        if (this._dashContainer) {
            this._dashContainer.connectObject('child-added', () => {
                if (!this._reordering)
                    this._queueOrderSync();
            }, this);
        }

        // Adapt light/dark contrast from dock background
        if (this._dash?._background) {
            this._dash._background.connectObject('style-changed',
                () => this._syncDockContrast(), this);
        }

        this._metricsListener = snapshot => {
            this._latestSnapshot = snapshot;
            this._renderSnapshot();
        };
        this._monitor.addListener(this._metricsListener);

        this._syncArrowIcon();
        this._attachToDash();
        this._syncDockContrast();

        this.connect('destroy', () => this._onDestroy());
    }

    _buildContextMenu() {
        const arrowSide = this._position;
        this._menu = new PopupMenu.PopupMenu(this._arrowButton, 0.5, arrowSide);
        this._menuManager = new PopupMenu.PopupMenuManager(this);
        this._menuManager.addMenu(this._menu);
        Main.uiGroup.add_child(this._menu.actor);
        this._menu.actor.hide();

        this._toggleMenuItem = new PopupMenu.PopupMenuItem(
            this._expanded ? 'Minimize Stats' : 'Extend Stats'
        );
        this._toggleMenuItem.connect('activate', () => this._toggleExpanded());
        this._menu.addMenuItem(this._toggleMenuItem);

        const refreshItem = new PopupMenu.PopupMenuItem('Refresh Now');
        refreshItem.connect('activate', () => this._monitor.refreshNow());
        this._menu.addMenuItem(refreshItem);

        this._menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());

        const sysMonItem = new PopupMenu.PopupMenuItem('Open System Monitor');
        sysMonItem.connect('activate', () => this._openSystemMonitor());
        this._menu.addMenuItem(sysMonItem);

        const sessionsItem = new PopupMenu.PopupMenuItem('Power Session Records…');
        sessionsItem.connect('activate', () => this._onOpenPrefs?.());
        this._menu.addMenuItem(sessionsItem);

        const prefsItem = new PopupMenu.PopupMenuItem('Dock Stats Settings');
        prefsItem.connect('activate', () => this._onOpenPrefs?.());
        this._menu.addMenuItem(prefsItem);

        this._menu.connect('open-state-changed', (_menu, isOpen) => {
            if (isOpen) {
                this._hideTooltip();
                this._dash?.emit?.('menu-opened');
            } else {
                this._dash?.emit?.('menu-closed');
            }
        });
    }

    _openMenu() {
        if (!this._menu)
            return;
        this._toggleMenuItem.label.text = this._expanded ? 'Minimize Stats' : 'Extend Stats';
        this._menu.toggle();
    }

    _openSystemMonitor() {
        const appSys = Shell.AppSystem.get_default();
        const desktopCandidates = [
            'net.nokyan.Resources.desktop',
            'org.gnome.SystemMonitor.desktop',
            'gnome-system-monitor.desktop',
            'io.missioncenter.MissionCenter.desktop',
        ];
        for (const id of desktopCandidates) {
            const app = appSys.lookup_app(id);
            if (app) {
                app.activate();
                return;
            }
        }
        for (const bin of ['resources', 'gnome-system-monitor', 'mission-center']) {
            if (GLib.find_program_in_path(bin)) {
                try {
                    GLib.spawn_command_line_async(bin);
                } catch {
                    // ignore spawn errors
                }
                return;
            }
        }
    }

    _attachToDash() {
        if (!this._dashContainer || this._destroyed)
            return;
        if (this.get_parent() !== this._dashContainer) {
            this.get_parent()?.remove_child(this);
            this._dashContainer.add_child(this);
        }
        this._syncPositionInDash();
    }

    _queueOrderSync() {
        if (this._orderIdleId || this._destroyed)
            return;
        this._orderIdleId = GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
            this._orderIdleId = 0;
            if (!this._destroyed)
                this._syncPositionInDash();
            return GLib.SOURCE_REMOVE;
        });
    }

    _syncPositionInDash() {
        if (!this._dashContainer || this.get_parent() !== this._dashContainer)
            return;

        this._reordering = true;
        try {
            const showApps = this._dash?._showAppsIcon;
            const showAppsAtTop = this._dockSettings
                ? this._dockSettings.get_boolean('show-apps-at-top')
                : false;

            if (showApps && showApps.get_parent() === this._dashContainer && !showAppsAtTop) {
                this._dashContainer.set_child_below_sibling(this, showApps);
            } else {
                this._dashContainer.set_child_above_sibling(this, null);
            }
        } finally {
            this._reordering = false;
        }
    }

    _syncDockContrast() {
        try {
            const bg = this._dash?._background;
            if (!bg || !bg.get_stage())
                return;
            const color = bg.get_theme_node().get_background_color();
            if (color.alpha < 20)
                return;
            const lum = 0.299 * color.red + 0.587 * color.green + 0.114 * color.blue;
            const isLight = lum > 155;
            if (isLight)
                this.add_style_class_name('light-dock');
            else
                this.remove_style_class_name('light-dock');

            for (const row of [
                this._cpuRow, this._ramRow, this._gpuRow,
                this._dgpuRow, this._diskRow, this._swapRow,
                this._netRow, this._batRow,
            ])
                row?.setLightDock(isLight);
        } catch {
            // Keep default dark dock styling
        }
    }

    _toggleExpanded() {
        const next = !this._expanded;
        this._settings.set_boolean('expanded', next);
    }

    _syncExpandedState() {
        this._expanded = this._settings.get_boolean('expanded');
        this._applyExpandedClass();
        this._syncArrowIcon();
        this._extraBox.remove_all_transitions();
        this._extraDivider.visible = this._expanded;
        this._extraBox.visible = this._expanded;
        if (this._expanded) {
            this._extraBox.opacity = 0;
            this._extraBox.ease({
                opacity: 255,
                duration: 140,
                mode: Clutter.AnimationMode.EASE_OUT_QUAD,
            });
        } else {
            this._extraBox.opacity = 255;
        }
        this._renderSnapshot();
    }

    _syncShowGraphs() {
        const showGraphs = this._settings.get_boolean('show-graphs');
        for (const row of [
            this._cpuRow, this._ramRow, this._gpuRow,
            this._dgpuRow, this._diskRow, this._swapRow,
            this._netRow, this._batRow,
        ])
            row?.setShowGraph(showGraphs);
    }

    _applyExpandedClass() {
        if (this._expanded)
            this.add_style_class_name('expanded');
        else
            this.remove_style_class_name('expanded');
    }

    _syncArrowIcon() {
        if (this._isHorizontal) {
            this._arrowIcon.icon_name = this._expanded
                ? 'pan-start-symbolic'
                : 'pan-end-symbolic';
        } else {
            this._arrowIcon.icon_name = this._expanded
                ? 'pan-down-symbolic'
                : 'pan-up-symbolic';
        }
        this._arrowButton.accessible_name = this._expanded ? 'Minimize stats' : 'Extend stats';
    }

    _renderSnapshot() {
        const s = this._latestSnapshot;
        if (!s || this._destroyed)
            return;

        const extended = this._expanded;
        const showTemp = this._settings.get_boolean('show-cpu-temp');
        const showDisk = this._settings.get_boolean('show-disk');
        const showNet = this._settings.get_boolean('show-net');
        const showBat = this._settings.get_boolean('show-battery');
        const showSwap = this._settings.get_boolean('show-swap');

        const hist = s.history ?? {};

        this._cpuRow.setMetric({
            valueText: `${s.cpuPct}%`,
            pct: s.cpuPct,
            history: hist.cpu,
            badgeText: extended && showTemp && s.cpuTempC !== null ? `${s.cpuTempC}°` : null,
        });

        this._ramRow.setMetric({
            valueText: `${s.ramPct}%`,
            pct: s.ramPct,
            history: hist.ram,
            subText: extended ? formatGiBPairCompact(s.ramUsedGiB, s.ramTotalGiB) : null,
        });

        // Primary GPU row: if dual GPU and extended, show iGPU detail or combined active GPU
        let gpuBadge = null;
        if (extended && showTemp) {
            if (s.dgpuPresent && s.dgpuActive && s.dgpuTempC !== null && s.igpuPct === null)
                gpuBadge = `${s.dgpuTempC}°`;
            else if (s.igpuTempC !== null)
                gpuBadge = `${s.igpuTempC}°`;
        }
        const useIgpu = extended && s.dgpuPresent && s.igpuPct !== null;
        this._gpuRow.setMetric({
            label: useIgpu ? 'iGPU' : 'GPU',
            badgeText: gpuBadge,
            valueText: `${useIgpu ? s.igpuPct : s.gpuPct}%`,
            pct: useIgpu ? s.igpuPct : s.gpuPct,
            history: useIgpu ? hist.igpu : hist.gpu,
        });

        // Extended rows
        if (extended) {
            if (s.dgpuPresent) {
                this._dgpuRow.visible = true;
                if (s.dgpuActive) {
                    const vramText = s.dgpuMemTotalMB > 0
                        ? formatGiBPairCompact(s.dgpuMemUsedMB / 1024, s.dgpuMemTotalMB / 1024)
                        : null;
                    this._dgpuRow.setMetric({
                        badgeText: showTemp && s.dgpuTempC !== null ? `${s.dgpuTempC}°` : null,
                        valueText: `${s.dgpuPct ?? 0}%`,
                        pct: s.dgpuPct ?? 0,
                        history: hist.dgpu,
                        subText: vramText,
                    });
                } else {
                    this._dgpuRow.setMetric({
                        valueText: 'IDLE',
                        pct: 0,
                        history: hist.dgpu,
                        idle: true,
                    });
                }
            } else {
                this._dgpuRow.visible = false;
            }

            if (showDisk && s.diskPct !== null) {
                this._diskRow.visible = true;
                this._diskRow.setMetric({
                    valueText: `${s.diskPct}%`,
                    pct: s.diskPct,
                    history: hist.disk,
                    subText: formatGiBPairCompact(s.diskUsedGiB, s.diskTotalGiB),
                });
            } else {
                this._diskRow.visible = false;
            }

            if (showSwap && s.swapPct !== null) {
                this._swapRow.visible = true;
                this._swapRow.setMetric({
                    valueText: `${s.swapPct}%`,
                    pct: s.swapPct,
                    history: hist.swap,
                    subText: formatGiBPairCompact(s.swapUsedGiB, s.swapTotalGiB),
                });
            } else {
                this._swapRow.visible = false;
            }

            if (showNet) {
                this._netRow.visible = true;
                const rxHist = hist.netRx ?? [];
                const txHist = hist.netTx ?? [];
                let peakBps = 16 * 1024;
                for (const v of rxHist) {
                    if (v > peakBps)
                        peakBps = v;
                }
                for (const v of txHist) {
                    if (v > peakBps)
                        peakBps = v;
                }
                this._netRow.setMetric({
                    valueText: `↓${formatRateCompact(s.netRxBps)}`,
                    pct: null,
                    history: rxHist,
                    secondaryHistory: txHist,
                    maxValue: peakBps * 1.15,
                    subText: `↑ ${formatRateCompact(s.netTxBps)}`,
                    isNet: true,
                });
            } else {
                this._netRow.visible = false;
            }

            if (showBat && (s.batteryPct !== null || s.systemPowerW !== null)) {
                this._batRow.visible = true;
                const rowLabel = s.batteryPct !== null ? 'BAT' : 'PWR';
                let batBadge = null;
                if (s.batteryPct !== null) {
                    batBadge = s.batteryStatus === 'Charging'
                        ? `+${s.batteryPct}%`
                        : `${s.batteryPct}%`;
                }

                let powerVal = '0.0W';
                if (s.batteryStatus === 'Charging' && s.batteryPowerW !== null && s.batteryPowerW > 0.1)
                    powerVal = formatPowerCompact(s.batteryPowerW, {charging: true});
                else if (s.batteryStatus === 'Discharging' && s.batteryPowerW !== null && s.batteryPowerW > 0.1)
                    powerVal = formatPowerCompact(s.batteryPowerW);
                else if (s.systemPowerW !== null && s.systemPowerW > 0.1)
                    powerVal = formatPowerCompact(s.systemPowerW, {estimated: s.powerEstimated});
                else if (s.batteryPct !== null)
                    powerVal = '0.0W';

                let powerLevel = 'level-low';
                if (s.batteryStatus === 'Discharging' && s.batteryPct !== null) {
                    if (s.batteryPct <= 15)
                        powerLevel = 'level-high';
                    else if (s.batteryPct <= 30)
                        powerLevel = 'level-mid';
                }

                const pwrHist = hist.power ?? [];
                let peakPwr = 25;
                for (const v of pwrHist) {
                    if (v > peakPwr)
                        peakPwr = v;
                }

                this._batRow.setMetric({
                    label: rowLabel,
                    badgeText: batBadge,
                    valueText: powerVal,
                    pct: null,
                    levelOverride: powerLevel,
                    history: pwrHist,
                    maxValue: peakPwr * 1.15,
                    subText: Number.isFinite(s.sessionTotalWh)
                        ? `Σ ${formatEnergyCompact(s.sessionTotalWh)}`
                        : null,
                    isNet: powerVal.length >= 6,
                });
            } else {
                this._batRow.visible = false;
            }
        }

        if (this._tooltip.visible)
            this._updateTooltipText();
    }

    _onHoverChanged() {
        if (this._tooltipTimeoutId) {
            GLib.source_remove(this._tooltipTimeoutId);
            this._tooltipTimeoutId = 0;
        }
        if (this.hover && !this._menu?.isOpen) {
            this._tooltipTimeoutId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, TOOLTIP_DELAY_MS, () => {
                this._tooltipTimeoutId = 0;
                if (this.hover && !this._destroyed && !this._menu?.isOpen)
                    this._showTooltip();
                return GLib.SOURCE_REMOVE;
            });
        } else {
            this._hideTooltip();
        }
    }

    _updateTooltipText() {
        const s = this._latestSnapshot;
        if (!s) {
            this._tooltip.text = this._expanded ? 'Click arrow to minimize' : 'Click arrow to extend';
            return;
        }

        const lines = [];
        const cpuTemp = s.cpuTempC !== null ? ` · ${s.cpuTempC}°C` : '';
        lines.push(`CPU: ${s.cpuPct}%${cpuTemp}`);
        lines.push(`RAM: ${s.ramPct}% (${s.ramUsedGiB.toFixed(1)} / ${s.ramTotalGiB.toFixed(1)} GiB)`);

        if (s.igpuPct !== null) {
            const igpuTemp = s.igpuTempC !== null ? ` · ${s.igpuTempC}°C` : '';
            lines.push(`iGPU: ${s.igpuPct}%${igpuTemp}`);
        }
        if (s.dgpuPresent) {
            if (s.dgpuActive) {
                const mem = s.dgpuMemTotalMB > 0
                    ? ` · ${(s.dgpuMemUsedMB / 1024).toFixed(1)}/${(s.dgpuMemTotalMB / 1024).toFixed(1)} GiB`
                    : '';
                const dTemp = s.dgpuTempC !== null ? ` · ${s.dgpuTempC}°C` : '';
                lines.push(`RTX: ${s.dgpuPct ?? 0}%${mem}${dTemp}`);
            } else {
                lines.push('RTX: Sleeping (0%)');
            }
        } else if (s.igpuPct === null) {
            lines.push(`GPU: ${s.gpuPct}%`);
        }

        if (s.diskPct !== null)
            lines.push(`Disk /: ${s.diskPct}% (${Math.round(s.diskUsedGiB)} / ${Math.round(s.diskTotalGiB)} GiB)`);
        lines.push(`Net: ↓ ${formatRateCompact(s.netRxBps)}/s  ↑ ${formatRateCompact(s.netTxBps)}/s`);
        if (s.batteryPct !== null) {
            const batStatus = s.batteryStatus ?? 'OK';
            let pwrDetail = '';
            if (s.batteryStatus === 'Charging' && s.batteryPowerW !== null && s.batteryPowerW > 0.1) {
                const dur = s.batteryTimeMin ? ` · ${formatDurationCompact(s.batteryTimeMin)} to full` : '';
                pwrDetail = ` · ${formatPowerCompact(s.batteryPowerW, {charging: true})}${dur}`;
            } else if (s.batteryStatus === 'Discharging' && s.batteryPowerW !== null && s.batteryPowerW > 0.1) {
                const dur = s.batteryTimeMin ? ` · ~${formatDurationCompact(s.batteryTimeMin)} left` : '';
                pwrDetail = ` · ${formatPowerCompact(s.batteryPowerW)}${dur}`;
            } else if (s.systemPowerW !== null && s.systemPowerW > 0.1) {
                pwrDetail = ` · Compute ${formatPowerCompact(s.systemPowerW, {estimated: s.powerEstimated})}`;
            }
            lines.push(`Battery: ${s.batteryPct}% (${batStatus}${pwrDetail})`);
        } else if (s.systemPowerW !== null) {
            lines.push(`Power: ${formatPowerCompact(s.systemPowerW, {estimated: s.powerEstimated})}`);
        }
        if (Number.isFinite(s.sessionTotalWh)) {
            const dur = formatSecondsDuration(s.sessionActiveSec ?? 0);
            const avg = formatPowerCompact(s.sessionAvgW ?? 0);
            const peak = formatPowerCompact(s.sessionPeakW ?? 0);
            lines.push(`Session: ${formatEnergyCompact(s.sessionTotalWh)} (${dur} · avg ${avg} · peak ${peak})`);
            if (Number.isFinite(s.previousSessionWh)) {
                const prevDur = formatSecondsDuration(s.previousSessionSec ?? 0);
                lines.push(`Prev session: ${formatEnergyCompact(s.previousSessionWh)} (${prevDur})`);
            }
        }
        lines.push(this._expanded ? 'Click arrow to minimize' : 'Click arrow to extend');

        this._tooltip.text = lines.join('\n');
    }

    _showTooltip() {
        if (!this.get_stage())
            return;
        this._updateTooltipText();
        this._tooltip.show();
        this._tooltip.ensure_style();

        const [stageX, stageY] = this.get_transformed_position();
        const [width, height] = this.get_transformed_size();
        const [, , natW, natH] = this._tooltip.get_preferred_size();

        const monitor = Main.layoutManager.findMonitorForActor(this);
        const minX = monitor ? monitor.x + 4 : 4;
        const maxX = monitor ? monitor.x + monitor.width - natW - 4 : global.stage.width - natW - 4;
        const minY = monitor ? monitor.y + 4 : 4;
        const maxY = monitor ? monitor.y + monitor.height - natH - 4 : global.stage.height - natH - 4;

        let x = stageX;
        let y = stageY;
        const gap = 8;

        if (this._position === St.Side.LEFT) {
            x = stageX + width + gap;
            y = stageY + Math.round((height - natH) / 2);
        } else if (this._position === St.Side.RIGHT) {
            x = stageX - natW - gap;
            y = stageY + Math.round((height - natH) / 2);
        } else if (this._position === St.Side.BOTTOM) {
            x = stageX + Math.round((width - natW) / 2);
            y = stageY - natH - gap;
        } else if (this._position === St.Side.TOP) {
            x = stageX + Math.round((width - natW) / 2);
            y = stageY + height + gap;
        }

        x = Math.min(maxX, Math.max(minX, x));
        y = Math.min(maxY, Math.max(minY, y));
        this._tooltip.set_position(Math.round(x), Math.round(y));
    }

    _hideTooltip() {
        if (this._tooltip)
            this._tooltip.hide();
    }

    _onDestroy() {
        if (this._destroyed)
            return;
        this._destroyed = true;

        if (this._tooltipTimeoutId) {
            GLib.source_remove(this._tooltipTimeoutId);
            this._tooltipTimeoutId = 0;
        }
        if (this._orderIdleId) {
            GLib.source_remove(this._orderIdleId);
            this._orderIdleId = 0;
        }

        this._monitor.removeListener(this._metricsListener);

        for (const id of this._settingsIds)
            this._settings.disconnect(id);
        this._settingsIds = [];

        if (this._dockSettings) {
            for (const id of this._dashSignals)
                this._dockSettings.disconnect(id);
            this._dashSignals = [];
            this._dockSettings = null;
        }

        if (this._menu) {
            const menu = this._menu;
            this._menu = null;
            this._menuManager = null;
            menu.destroy();
        }

        if (this._tooltip) {
            const tooltip = this._tooltip;
            this._tooltip = null;
            if (tooltip.get_parent() === Main.uiGroup)
                Main.uiGroup.remove_child(tooltip);
            tooltip.destroy();
        }
    }
});
