# Every file kind RRF reads or writes on the SD card

Task 08's inventory (`docs/tasks/08-file-kinds-menu-data.md`, step 1). Everything below was found by
reading RRF `3.7.0-rc.1` source directly (line numbers re-mapped to `3.7.0-rc.2` by `scripts/rebase-citations.mjs`) — `git grep` across `src/`, following every file-name
constant to its actual use — not transcribed from the wiki or guessed from file extensions. Where
the original task listed a file that turned out to live somewhere different, or not to exist at all
at this baseline, that's corrected here and called out.

## The seven top-level directories

RRF's own list, `Config/Configuration.h:298-304` — one place, not scattered. The task's own draft
list didn't have a fixed directory for menu files; `MENU_DIR` shows it does.

| Path | Constant | Citation | In scope? |
| --- | --- | --- | --- |
| `0:/sys/` | `DEFAULT_SYS_DIR` (changeable via `M505`) | `Config/Configuration.h:300` | Yes — the bulk of this table |
| `0:/gcodes/` | `GCODE_DIR` | `Config/Configuration.h:299` | Yes — print files |
| `0:/macros/` | `MACRO_DIR` | `Config/Configuration.h:301` | Yes — user macros |
| `0:/filaments/<name>/` | `FILAMENTS_DIRECTORY` | `Config/Configuration.h:302` | Yes — per-filament config/load/unload |
| `0:/menu/` | `MENU_DIR` | `Config/Configuration.h:304` | Yes — 12864-display menu files |
| `0:/www/` | `DEFAULT_WEB_DIR` | `Config/Configuration.h:298` | **Out of scope** — DWC's own files |
| `0:/firmware/` | `FIRMWARE_DIRECTORY` | `Config/Configuration.h:303` | **Out of scope** — firmware binaries |

`0:/sys/accelerometer/` (accelerometer captures) is a subpath of the sys directory, not a separate
top-level one.

## `0:/sys/` — configuration and system macros

| Path | `FileKind` | Syntax | Role / who runs it | Stampable | Citation |
| --- | --- | --- | --- | --- | --- |
| `config.g` | `config` | gcode | Read at startup | Yes | `GCodes.h:324` `CONFIG_FILE` |
| `config.g.bak` | `config` | gcode | A backup copy RRF itself keeps of `config.g` before overwriting it | Yes | `GCodes.h:325` `CONFIG_BACKUP_FILE` — **not in the original task list**, found in this pass |
| `config-override.g` | `config-override` | gcode | Written by `M500`; read by `M501` and, if present, automatically after `config.g` at startup | Yes | `GCodes.h:333` `CONFIG_OVERRIDE_G`; write site `GCodes2.cpp` `case 500`; read `case 501` |
| `board.txt` | `board-config` | text | **STM32 firmware only** (`gloomyandy/RepRapFirmware`; Duet mainline never reads it). Per-board hardware settings - pins, SD-card type, driver types, SPI/CAN/WiFi wiring - read at boot as an override of the `rrfboot.txt` baked into the firmware. Its own `key = value` / `key = { a, b }` grammar, not G-code; `files/boardTxt.ts` (`parseBoardTxt`) reads it the way the loader does | **Never** (not G-code, and a stamp line would be read as a key) | STM32 fork `v3.7-dev` (`2660444`) `src/Hardware/TGBTC/BoardConfig.cpp:72` `boardConfigFile`, loaded at `:788` (`BoardConfig::Init`); grammar `:1488-1728` `GetConfigKeys`; keys `:81-204` `boardConfigs[]` |
| `bed.g` | `system-macro` (`role: "bed"`) | gcode | Run by `G32` | Yes | `GCodes.h:326` `BED_EQUATION_G` |
| `mesh.g` | `system-macro` (`role: "mesh"`) | gcode | Run by `G29` | Yes | `GCodes.h:327` `MESH_G` |
| `pause.g` | `system-macro` (`role: "pause"`) | gcode | Run on pause (`M25`/`M226`/a pause trigger) | Yes | `GCodes.h:328` `PAUSE_G` |
| `resume.g` | `system-macro` (`role: "resume"`) | gcode | Run by `M24` after a pause | Yes | `GCodes.h:329` `RESUME_G` |
| `cancel.g` | `system-macro` (`role: "cancel"`) | gcode | Run when a paused print is cancelled | Yes | `GCodes.h:330` `CANCEL_G` |
| `start.g` | `system-macro` (`role: "start"`) | gcode | Run when an SD print job begins | Yes | `GCodes.h:331` `START_G`; run site `GCodes.cpp:3895` |
| `stop.g` | `system-macro` (`role: "stop"`) | gcode | Run on `M0`/`M1` or job completion | Yes | `GCodes.h:332` `STOP_G`; run sites `GCodes2.cpp:831`, `GCodes4.cpp:859` |
| `daemon.g` | `system-macro` (`role: "daemon"`) | gcode | Run periodically in the background, if present | Yes | `GCodes.h:341` `DAEMON_G` |
| `runonce.g` | `system-macro` (`role: "runonce"`) | gcode | Run once after `config.g` at startup, then deleted by the user's own script (RRF doesn't delete it) | Yes | `GCodes.h:342` `RUNONCE_G` |
| `resurrect.g` | `system-macro` (`role: "resurrect"`) | gcode | Run by `M916` to resume after a power failure | Yes | `GCodes.h:338` `RESUME_AFTER_POWER_FAIL_G` |
| `resurrect-prologue.g` | `system-macro` (`role: "resurrect-prologue"`) | gcode | Run before `resurrect.g`, if present | Yes | `GCodes.h:339` `RESUME_PROLOGUE_G` |
| `filament-change.g` | `system-macro` (`role: "filament-change"`) | gcode | Run on a filament-change pause (`M600`-style) | Yes | `GCodes.h:340` `FILAMENT_CHANGE_G` |
| `home<letter>.g` (e.g. `homex.g`) | `system-macro` (`role: "home"`) | gcode | Run by `G28 <letter>` for one axis. Filename is `"home" + lowercase(axisLetter) + ".g"`, **except** when the configured axis letter is already lowercase (an extra/reused axis — see task 05's `AllowedAxisLetters` finding), in which case it is escaped with a leading apostrophe: axis `a` homes from `home'a.g`, not `homea.g` (which would collide with axis `A`'s file) | Yes | Default: `Movement/Kinematics/Kinematics.cpp:194` (`Kinematics::GetHomingFileName`, the generic implementation; per-kinematics-type overrides exist — e.g. `Kinematics::HomeAllFileName`'s sibling constants `HomeRadiusFileName`/`HomeBedFileName` (`PolarKinematics.h:45-46`), `HomeProximalFileName`/`HomeDistalFileName` (`ScaraKinematics.h:57-58`), and fixed names like `homex.g`/`homey.g` checked literally in `PolarKinematics.cpp:266,270` and `ScaraKinematics.cpp:417,421`, `homedelta.g` (`LinearDeltaKinematics.cpp:1012`, `RotaryDeltaKinematics.cpp:661`), `home5barscara.g` (`FiveBarScaraKinematics.h:50`) |
| `homeall.g` | `system-macro` (`role: "homeall"`) | gcode | Run by a bare `G28` (home all axes) | Yes | `Movement/Kinematics/Kinematics.cpp:23` `Kinematics::HomeAllFileName` |
| `deployprobe.g`, `deployprobe<N>.g` | `system-macro` (`role: "deployprobe"`) | gcode | Deploy Z probe `N` (or the generic form if `<N>.g` doesn't exist) | Yes | `GCodes.h:317` `DEPLOYPROBE`; use `GCodes3.cpp:1211,1220` |
| `retractprobe.g`, `retractprobe<N>.g` | `system-macro` (`role: "retractprobe"`) | gcode | Retract Z probe `N` | Yes | `GCodes.h:318` `RETRACTPROBE`; use `GCodes3.cpp:1233,1242` |
| `tfree.g`, `tfree<N>.g` | `system-macro` (`role: "tfree"`) | gcode | Run when freeing tool `N` on a tool change | Yes | `GCodes.h:322` `TFREE`; use `GCodes4.cpp:434,437` |
| `tpre.g`, `tpre<N>.g` | `system-macro` (`role: "tpre"`) | gcode | Run before selecting tool `N` | Yes | `GCodes.h:320` `TPRE`; use `GCodes4.cpp:462,465` |
| `tpost.g`, `tpost<N>.g` | `system-macro` (`role: "tpost"`) | gcode | Run after selecting tool `N` | Yes | `GCodes.h:321` `TPOST`; use `GCodes4.cpp:515,518` |
| `<event-type>.g` - `heater-fault.g`, `driver-error.g`, `driver-stall.g`, `driver-warning.g`, `filament-error.g`, `expansion-timeout.g`, `expansion-reconnect.g`, `main-board-power-fail.g`, `mcu-temperature-warning.g`, `overvoltage.g`, `undervoltage.g`, and (RRF 3.7.0-rc.2) `board-temperature-warning.g`, `board-over-temperature.g` | `system-macro` (`role`: the file's own basename, e.g. `"heater-fault"`) | gcode | Event handlers: run when that event is processed, with parameters `D` (device number), `B` (CAN address), `P` (extra info) and `S` (the event's description text). If the file is absent RRF takes the event's built-in default action instead (usually a console message; a heater fault, filament error, driver error or board over-temperature pauses the print). All thirteen `EventType` enumerators are listed in `src/files/events.ts` with what each parameter means for it, which four are never raised automatically, and their default actions. | Yes | `Platform/Event.cpp:94-103` `Event::GetMacroFileName` (enumerator name, `_` -> `-`, plus `.g`); `GCodes/GCodes3.cpp:1604-1657` `GCodes::ProcessEvent`; enum `Duet3D/CANlib` `src/RRF3Common.h:326` |
| `trigger<N>.g` | `system-macro` (`role: "trigger"`) | gcode | Run when trigger input `N` fires (`M581`-configured) | Yes | `GCodes.cpp:1027` (`filename.printf("trigger%u.g", ...)`) |
| `<Letter><Number>.g`, `<Letter><Number>.<Fraction>.g` (e.g. `G27.g`, `M577.g`, `G38.2.g`) | `system-macro` (`role: "custom-code"`) | gcode | Run for an otherwise-unimplemented G/M code (RRF's "Custom GCodes" mechanism) — matches any `[GM][0-9]+(\.[0-9]+)?\.g` filename, so this is a pattern, not a fixed list. `classifyFile` goes by the name alone; whether RRF would actually run the file for that code (`sys/M104.g` never runs - M104 is implemented) is `files/customCodes.ts`'s `reachesMacroFile`. A `T<n>.g` is **not** one (`TryMacroFile` is only reached from `HandleGcode`/`HandleMcode`; corrected 2026-09-28, the pattern used to accept `T`) | Yes | `GCodes2.cpp:4907-4927` `GCodes::TryMacroFile` (confirmed in this pass, not just cited from the wiki) |
| `heightmap.csv` | `height-map` | csv | Written by `G29 S1`/read by `G29 S0`; the file the loader itself requires to start with `HeightMapComment` then a label line — see task 09's stamp rules | **Never** | `GCodes.h:334` `DefaultHeightMapFile`; directory resolution `GCodes6.cpp:467-472` (`MakeSysFileName`); loader `Movement/BedProbing/Grid.cpp` |
| `probePoints.csv` | `probe-points` | csv | Multi-point manual bed probing point list | **Never** | `GCodes.h:344` `DefaultProbeProbePointsFile` (behind `SUPPORT_PROBE_POINTS_FILE`) |
| `eventlog.txt` | `event-log` | text | Written by `M929` (default name; `M929 P"..."` overrides it) | No (append-only log, not G-code) | `Config/Configuration.h:316` `DEFAULT_LOG_FILE`; default-name site `Platform/Platform.cpp:3417`; directory `Platform/Logger.cpp:41` (`OpenSysFile`) |
| `accelerometer/<board>_<yyyy-mm-dd>_<hh.mm.ss>.csv` | `accelerometer-data` | csv | Written by `M956` | No | `Accelerometers/Accelerometers.cpp:612` |

**Correction (2026-09-28) - `filament-error.g`**: an earlier version of this table said it is "defined
but not actually invoked anywhere", because the `FILAMENT_ERROR` constant (`GCodes.h:319`) is never
referenced. The constant is unused, but the file is not: `filament_error` is an `EventType`, and
`Event::GetMacroFileName` builds its handler's name from the type (`FilamentMonitor.cpp:486` raises
it). RRF does run `filament-error.g`, and the same event-system mechanism means every other event
macro in the row above was missing from this inventory too - that is what the wiki's `Events.md`
lists and this table now carries.

## `0:/filaments/<name>/`

| Path | `FileKind` | Syntax | Role | Stampable | Citation |
| --- | --- | --- | --- | --- | --- |
| `config.g` | `filament-config` | gcode | Applies the filament's own settings (temperatures, retraction) when it's loaded | Yes | `GCodes.h:336` `CONFIG_FILAMENT_G`; use `GCodes2.cpp:4490` |
| `load.g` | `filament-load` | gcode | Runs when this filament is loaded (`M701`) | Yes | `GCodes.h:335` `LOAD_FILAMENT_G`; use `GCodes.cpp:4800` |
| `unload.g` | `filament-unload` | gcode | Runs when this filament is unloaded (`M702`) | Yes | `GCodes.h:337` `UNLOAD_FILAMENT_G`; use `GCodes.cpp:4841` |

**Correction to the original task list**: `load.g`/`unload.g`/a filament's own `config.g` are *only*
ever referenced under `filaments/<name>/` (confirmed — every use site builds the path from
`FILAMENTS_DIRECTORY`); there is no separate top-level `/sys/load.g` or `/sys/unload.g`. The task's
draft inventory implied these were `/sys` files; they are not.

A `filament.json` per-filament metadata file is mentioned only in a source comment
(`Tools/Filament.h:24`, "should be stored in a dedicated file... like .../filament.json") and is not
actually read or written anywhere in `3.7.0-rc.1` — left out of the table as aspirational, not real.

## `0:/gcodes/`

| Path | `FileKind` | Syntax | Stampable | Citation |
| --- | --- | --- | --- | --- |
| any file (recursively) | `print-file` | gcode | Yes — a stamp is a `;` comment near the top; `Storage/FileInfoParser.cpp` scans header/footer chunks for slicer metadata and doesn't require line 1 to be anything specific (task 09 verified this directly before relying on it) | `Config/Configuration.h:299` `GCODE_DIR` |

## `0:/macros/`

| Path | `FileKind` | Syntax | Stampable | Citation |
| --- | --- | --- | --- | --- |
| any file (recursively), including menu files under `0:/menu/` if a machine keeps them there | `user-macro` (gcode) or `menu` (see below), by content/extension | gcode or menu | Yes | `Config/Configuration.h:301` `MACRO_DIR` |

## `0:/menu/` — 12864-display menu files

`MENU_DIR` (`Config/Configuration.h:304`); loaded by `Display/Menu.cpp`'s `Menu::Reload()`
(`OpenFile(MENU_DIR, fname, ...)`). `.g` extension is NOT used for menu files, so `classifyFile`
distinguishes them by **directory** (a `menu` path segment - the fixed `0:/menu/` root, or a
`menu/` segment anywhere for tolerance), not by extension.

| Path | `FileKind` | Syntax | Stampable | Citation |
| --- | --- | --- | --- | --- |
| `menu/*` (any file without an image extension) | `menu` | menu | Yes — `;` starts a comment (confirmed directly: `Menu::ParseMenuLine`'s first check is `*commandWord == ';' \|\| *commandWord == 0`) | `Display/Menu.cpp:239-242`; wiki `Display_12864_menu.md` |
| `menu/*.img`, `menu/*.xbm`, `menu/*.bmp`, `menu/*.bin` (an image the `image` command references) | `menu-image` | binary | Never | `Display/Menu.cpp`'s `image` command handling (`ImageMenuItem`); wiki `Display_12864_menu.md` |

## Out of scope (not this package's concern at all)

| Path | Why |
| --- | --- |
| `0:/firmware/*` | Firmware binaries — `FIRMWARE_DIRECTORY`, `Config/Configuration.h:303` |
| `0:/www/*` | DWC's own served files — `DEFAULT_WEB_DIR`, `Config/Configuration.h:298` |
| Any plugin-installed file (DWC plugin ZIPs, their own SD-stored data) | Not RRF's own file, per the user's own scope decision (decision 3: "anything that's not a gcode, firmware file or plugin/dwc file") |

## `other`

Anything else on the card that doesn't match one of the rows above (an unrecognised file in `/sys`,
a user's own notes file, etc.) classifies as `FileKind: "other"`, `syntax: "text"` — never stamped,
since its format isn't known.
