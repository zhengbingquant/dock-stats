# Dock Stats

A lightweight, minimal GNOME Shell extension (`dock-stats@zbq`) that embeds real-time **CPU, RAM, GPU, Disk, Network, and Battery** telemetry with rolling sparkline usage graphs directly inside the **Ubuntu Dock** (`ubuntu-dock@ubuntu.com`).

Built for **GNOME Shell 48 / 49 / 50** (tested on Ubuntu 26.04 LTS Wayland).

<p align="center">
  <img src="docs/images/dock-comparison.png" alt="Dock Stats Minimized vs Extended View" width="540" />
</p>

---

## Features

- **Native In-Dock Footprint** — Sits cleanly inside the Ubuntu Dock right above the *Show Apps* icon without overlapping open windows or altering desktop workarea margins.
- **Extend / Minimize Arrow Toggle** — Click the top chevron arrow (or click anywhere on the minimized card) to expand or collapse detailed telemetry inside the dock. State persists via GSettings.
- **Task-Manager-Style Rolling Graphs** — Displays a 32-sample Cairo area sparkline under CPU, RAM, GPU, Disk, Network, and Power metrics at a crisp **500 ms** default refresh rate (configurable from 250 ms to 5000 ms), with an optional fallback to compact progress bars in Preferences.
- **Live Power Graph & Per-Session Energy Records** — Plots real-time system wattage (`W`) from `BAT*/power_now` (or `current_now × voltage_now`, plus APU/active dGPU compute fallback on AC Full) and integrates cumulative energy used (`Wh`) per computer boot/login session into `~/.local/share/dock-stats/sessions.json` (with suspend-gap clamping). Inspect current and past session records directly in the hover tooltip or in the **Power Sessions** Preferences tab.
- **Hybrid GPU & Battery Friendly** — Reads AMD/DRM `gpu_busy_percent` via sysfs and checks NVIDIA `power/runtime_status` before running `nvidia-smi` (throttled to at most once per second while active). Runtime-suspended (`D3cold`) discrete GPUs are never woken just for polling, and an idle 35-second backoff prevents `nvidia-smi` from keeping a recently woken dGPU from returning to sleep.
- **Hover Tooltip & Context Menu** — Hover over the dock card for exact numbers (`GiB`, temperatures, transfer rates, battery/power state, and session `Wh` totals). Right-click for quick actions (*Extend/Minimize*, *Refresh Now*, *Open System Monitor*, *Power Session Records…*, *Dock Stats Settings*) or middle-click to launch `resources` / System Monitor.
- **Orientation & Theme Adaptive** — Automatically switches layout between vertical (`LEFT`/`RIGHT`) and horizontal (`TOP`/`BOTTOM`) dock positions, and adapts text/contrast when a light dock background is detected.

---

## Desktop Preview & Hover Readout

<p align="center">
  <img src="docs/images/dock-desktop-preview.png" alt="Dock Stats Extended View with Floating Hover Tooltip" width="580" />
</p>

---

## Telemetry Overview

| Metric | Data Source | Minimized View | Extended View | Graph Color |
| :--- | :--- | :--- | :--- | :--- |
| **CPU** | `/proc/stat`, `hwmon` (`k10temp` / `coretemp` / `zenpower` / `acpitz`) | Usage `%` + graph | Usage `%` + temp (`°C`) + graph | Cyan (`#2eccf5`) |
| **RAM** | `/proc/meminfo` (`MemTotal`, `MemAvailable`) | Usage `%` + graph | Usage `%` + `used/total GiB` + graph | Indigo (`#8c8ffa`) |
| **GPU / iGPU** | `/sys/class/drm/card*/device/gpu_busy_percent`, `amdgpu` `hwmon` | Active GPU `%` + graph | iGPU `%` + temp (`°C`) + graph | Purple (`#bf85fa`) |
| **RTX (dGPU)** | `/sys/class/drm/card*/device/power/runtime_status` + `nvidia-smi` (only when active) | Combined into `GPU` | `IDLE` when suspended, or `%` + temp + VRAM + graph | Orange (`#fa9447`) |
| **DSK** | `Gio.File` filesystem query on `/` | Hidden | Root `/` `%` + `used/total GiB` + graph | Emerald (`#38d19e`) |
| **SWP** | `/proc/meminfo` (`SwapTotal`, `SwapFree`) *(opt-in in Settings)* | Hidden | Swap `%` + `used/total GiB` + graph | Slate (`#94b0d6`) |
| **NET** | `/proc/net/dev` (excludes `lo`, `veth*`, `docker*`) | Hidden | Live `↓` RX + `↑` TX rates + auto-scaled dual-trace graph | Pink `↓` / Blue dashed `↑` |
| **BAT / PWR** | `/sys/class/power_supply/BAT*` (`power_now`, `current_now`, `voltage_now`, `energy_now`) + APU/dGPU power fallback | Hidden | Battery `%` badge + live `W` power usage + auto-scaled `W` graph + session total (`Σ Wh`) | Gold (`#fabf40`) |

---

## Installation

### Prerequisites

- Ubuntu Desktop with **Ubuntu Dock** (`ubuntu-dock@ubuntu.com`) on GNOME Shell 48, 49, or 50
- `glib-compile-schemas` (`libglib2.0-bin`), `gnome-extensions` CLI, and `python3`

### Quick Install

```bash
git clone https://github.com/zhengbingquant/dock-stats.git
cd dock-stats
./install.sh
```

`install.sh` compiles the GSettings schema, packs the extension bundle with `gnome-extensions pack`, installs it into `~/.local/share/gnome-shell/extensions/dock-stats@zbq`, and enables it.

> **Wayland note:** On Ubuntu Wayland sessions, GNOME Shell only scans newly installed local extensions on login. If installing for the first time (or after updating JS modules), **log out and log back in** once to activate the updated extension.

---

## Usage & Controls

- **Left-click the arrow** (`⌃` / `⌄`) — Extend or minimize the detailed stats view.
- **Left-click anywhere on the card (when minimized)** — Quickly extend the stats view.
- **Hover** — Displays a floating tooltip beside the dock with exact temperatures, memory capacity, GPU power state, disk usage, and live network speeds.
- **Middle-click** — Launches your installed system monitor (`resources`, `gnome-system-monitor`, or `mission-center`).
- **Right-click** — Opens the context menu (*Extend/Minimize Stats*, *Refresh Now*, *Open System Monitor*, *Power Session Records…*, *Dock Stats Settings*).

---

## Configuration

Open the preferences window via right-click → **Power Session Records…** or **Dock Stats Settings**, or from a terminal:

```bash
gnome-extensions prefs dock-stats@zbq
```

The Preferences window provides two tabs:
- **Display** — Adjust refresh rate (`refresh-interval-ms`), toggle rolling graphs vs flat bars, and enable/disable individual extended rows.
- **Power Sessions** — View active and past computer session energy records (`Wh` total, active time, average/peak `W`, battery vs compute split) stored in `~/.local/share/dock-stats/sessions.json`, or clear past records.

Available settings (`org.gnome.shell.extensions.dock-stats`):

| GSettings Key | Default | Description |
| :--- | :--- | :--- |
| `expanded` | `false` | Whether the extended telemetry rows are visible |
| `show-graphs` | `true` | Render rolling Cairo sparkline graphs (`false` falls back to thin progress bars) |
| `refresh-interval-ms` | `500` | Sampling interval in milliseconds (`250`–`5000`; `500 ms` = 2 updates/sec) |
| `show-cpu-temp` | `true` | Show CPU and GPU thermal badges in extended mode |
| `show-disk` | `true` | Show root `/` disk utilization in extended mode |
| `show-net` | `true` | Show live download/upload throughput in extended mode |
| `show-battery` | `true` | Show battery percentage, live power graph (`W`), and session energy total (`Wh`) |
| `show-swap` | `false` | Show swap memory usage in extended mode when configured |

---

## Project Structure

```text
dock-stats/
├── extension.js                                    # Extension lifecycle & Ubuntu Dock discovery
├── dockWidget.js                                   # St UI widget, Cairo sparklines/bars, tooltip & menu
├── metrics.js                                      # Async /proc & /sys telemetry + rolling history buffer
├── prefs.js                                        # Adwaita / GTK4 Preferences window
├── stylesheet.css                                  # Dock styling & light/dark contrast support
├── metadata.json                                   # GNOME Shell extension manifest
├── install.sh                                      # Schema compilation, packing, and local install script
├── schemas/
│   └── org.gnome.shell.extensions.dock-stats.gschema.xml
├── tests/
│   └── test_metrics.js                             # Unit & live sampler tests (gjs -m)
└── docs/
    └── images/
        ├── dock-comparison.png
        └── dock-desktop-preview.png
```

---

## Development & Testing

Run the GJS unit and live-sampler test suite:

```bash
gjs -m tests/test_metrics.js
```

Reinstall after local changes:

```bash
./install.sh
```

---

## License

[MIT](LICENSE) © 2026 Teh Bing Quan
