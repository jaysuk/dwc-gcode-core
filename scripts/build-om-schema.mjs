#!/usr/bin/env node
/**
 * Builds `src/objectmodel/{versions,schema}.ts` (task 11, `docs/tasks/11-object-model-schema.md`).
 *
 * Two path-list sources, per version:
 *  - `@duet3d/objectmodel@<version>`'s own `dist/documentation.json` + `dist/deprecations.json`,
 *    when the npm package has them (every version in our window from `3.7.0-beta.1` onward).
 *  - For a version whose npm package has NO `documentation.json` (`3.6.3` in our window — see
 *    `docs/tasks/11-object-model-schema.md`'s Findings), this script instead derives the same path
 *    list directly from `Duet3D/ObjectModel`'s TypeScript source at the matching git tag: that repo
 *    is `@duet3d/objectmodel`'s own upstream, hand-maintained class-by-class mirror of RRF's real
 *    object model (confirmed field-for-field identical to RRF's C++ `OBJECT_MODEL_TABLE` for every
 *    class spot-checked - see Findings) - reading it is exactly "read the object model's authoritative
 *    source directly" for a version where the generated documentation doesn't exist yet.
 *
 * The TS-source path deriver is validated by running it against `3.7.0-rc.1`'s own tag too and
 * diffing the result against that version's REAL, npm-published `documentation.json` - see
 * `--validate`. Any deliberately-accepted difference is listed in `KNOWN_DERIVATION_GAPS` below,
 * with a reason; an unexplained difference fails `--validate` loudly rather than shipping quietly.
 *
 *   node scripts/build-om-schema.mjs --validate     # cross-checks the TS-source deriver against 3.7.0-rc.1's real documentation.json
 *   node scripts/build-om-schema.mjs                 # builds src/objectmodel/{versions,schema}.ts
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { defaultRrfClone } from "./lib/rrfClone.mjs";
import { tableKeysAt } from "./lib/rrfTables.mjs";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const OUT_DIR = join(ROOT, "src", "objectmodel");

// RRF tags (from the local RepRapFirmware clone) intersected with @duet3d/objectmodel's published
// npm versions, by EXACT string match (task 11's own decision 1) - RESTRICTED to versions >= 3.6.3
// (docs/tasks/README.md's support window). Computed once by hand (see 11-object-model-schema.md's
// Findings) rather than re-run live every build - it changes only when a new RRF release ships, the
// same review-gated cadence RRF_BASELINE itself moves on.
const VERSIONS_IN_WINDOW = ["3.6.3", "3.7.0-alpha.2", "3.7.0-beta.1", "3.7.0-beta.2", "3.7.0-beta.3", "3.7.0-rc.1", "3.7.0-rc.2", "3.7.0", "3.7.1-rc.1", "3.7.1"];

// A version the schema cannot carry object-model data for at all (`hasData: false`, never an endpoint of
// `objectModelPath`/`objectModelChanges`). Empty since `3.7.0-alpha.2` gained data below.
const NO_OM_SOURCE_AVAILABLE = new Set();

// `3.7.0-alpha.2`'s npm package has no `documentation.json` (confirmed) AND `Duet3D/ObjectModel` has no matching
// git tag (its earliest tag is `v3.6.3`, next is `v3.7.0-beta.4`), so its path list cannot be read from either. It is
// derived instead from its neighbours and RRF's own `OBJECT_MODEL_TABLE`s at the `3.7.0-alpha.2` tag (rule 12 ranks
// them first): a path present at BOTH neighbours (3.6.3 and beta.1) is present, one absent from both is absent, and
// one the neighbours disagree about takes the DEFAULT below unless RRF_TAG_DECISIONS overrides it -
//   - added by beta.1 (absent at 3.6.3, present at beta.1): absent, unless a table entry proves it was already there;
//   - gone by beta.1 (present at 3.6.3, absent at beta.1): present.
// `checkTableEvidence` (needs the RRF clone, `$RRF_CLONE` or a sibling `../RepRapFirmware`) fails the build when a
// leaf key's table entries contradict a default and the path is not listed in RRF_TAG_DECISIONS, so a new
// disagreement cannot slip through as a silent default. Keys that RRF's tables do not carry at all (DSF-owned
// `plugins[].started`, `sbc.dsf.communicationMethod`, ObjectModel-repo-only names) cannot be judged from RRF and
// keep the default.
const RRF_TABLE_DERIVED = new Set(["3.7.0-alpha.2"]);
const RRF_TAG_DECISIONS = {
	"3.7.0-alpha.2": {
		present: [
			// Move::objectModelTable table 2 ("currentMove") already had "distance" and "duration" at alpha.2 (git grep at the
			// tag: Movement/Move.cpp:198-199); 3.6.3 has neither. The per-motion-system copies (RawMove.cpp:79-80) arrived
			// later, so `move.motionSystems[].currentMove.*` stay at beta.1.
			{ path: "move.currentMove.distance", source: "RRF 3.7.0-alpha.2 Movement/Move.cpp:198 Move::objectModelTable, table 2 (currentMove)" },
			{ path: "move.currentMove.duration", source: "RRF 3.7.0-alpha.2 Movement/Move.cpp:199 Move::objectModelTable, table 2 (currentMove)" },
			// Third-order motion control (RRF bee83e350, in alpha.2): the Duet3D/ObjectModel v3.6.3 mirror declares both keys, RRF 3.6.3 serves
			// neither (see THIRD_ORDER_NOT_AT_363), so 3.6.3 drops them via an overlay and alpha.2 must say they are already there.
			{ path: "move.accelerationTime", source: "RRF 3.7.0-alpha.2 Movement/Move.cpp:162 Move::objectModelTable (SUPPORT_S_CURVE builds only)" },
			{ path: "move.usingSCurve", source: "RRF 3.7.0-alpha.2 Movement/Move.cpp:186 Move::objectModelTable (SUPPORT_S_CURVE builds only)" },
		],
		absent: [
			// RawMove.cpp:79-80 (the per-motion-system table) has no "distance"/"duration" entries at alpha.2 - `git grep` at the
			// tag finds only Move.cpp's - and first appears at beta.1. They share a leaf name with the two above, which is why
			// checkTableEvidence needs them decided rather than defaulted.
			{ path: "move.motionSystems[].currentMove.distance", source: "RRF 3.7.0-beta.1 Movement/RawMove.cpp:79 (absent at 3.7.0-alpha.2)" },
			{ path: "move.motionSystems[].currentMove.duration", source: "RRF 3.7.0-beta.1 Movement/RawMove.cpp:80 (absent at 3.7.0-alpha.2)" },
		],
	},
};

// Versions whose npm package has no `documentation.json` and so need the TS-source deriver, mapped
// to the matching `Duet3D/ObjectModel` git tag (that repo prefixes its tags with "v"; npm/RRF
// versions don't).
const DERIVE_FROM_TS_SOURCE = { "3.6.3": "v3.6.3" };

// Versions that HAVE a documentation.json AND a matching `Duet3D/ObjectModel` git tag: the tag's declared
// fields are unioned into documentation.json's list (and give every path's array depth). `3.7.0-beta.1`
// to `beta.3` have no tag, so for those two paths present at both 3.6.3 and rc.1 but missing from a beta's
// documentation.json are read as continuously present by `buildLifetimes`, same as before.
const UNION_TS_SOURCE = { "3.7.0-rc.1": "v3.7.0-rc.1", "3.7.0-rc.2": "v3.7.0-rc.2", "3.7.0": "v3.7.0", "3.7.1-rc.1": "v3.7.2-rc.2", "3.7.1": "v3.7.3" };

// The npm package (and Duet3D/ObjectModel tag, above) to read for a version when its own name does not exist: RRF 3.7.1-rc.1 is
// served by @duet3d/objectmodel 3.7.2-rc.2 (DuetWebControl tag v3.7.1-rc.1 pins exactly that; its "Version 3.7.1-rc.1" commit had 3.7.2-rc.1, whose only difference is the default input state), because the
// 3.7.1 line of the package is the one DWC 3.7.0 shipped with. RRF's own tables still decide (RRF_SOURCE_OVERLAYS).
// RRF 3.7.1 likewise: DuetWebControl tag v3.7.1 pins 3.7.3.
const NPM_PACKAGE_FOR = { "3.7.1-rc.1": "3.7.2-rc.2", "3.7.1": "3.7.3" };

// Where RRF's own `OBJECT_MODEL_TABLE`s and the `@duet3d/objectmodel` package (documentation.json AND the
// Duet3D/ObjectModel TypeScript tag) disagree about ONE release, RRF's tables decide (CLAUDE.md rule 12).
// Each overlay applies to the named version only: the package has not caught up with 3.7.0-rc.2's
// accelerometer move (its rc.2/rc.3 documentation.json still lists `boards[].accelerometer` and has no
// `sensors.accelerometers` - checked 2026-09-28), and a later release's own package data replaces this the
// moment it is tracked. `add` entries carry the RRF source they were read from (it becomes the path's
// `source`); `remove` entries carry a `note` saying where the data went, which the release-event store
// puts in the "removed" event's description so a user's `{boards[0].accelerometer.runs}` gets an answer.
const ACCEL_ADD_SOURCE = "RRF 3.7.1 Accelerometers/Accelerometers.cpp:45-57 Accelerometer::objectModelTable (orientation, points, port, resolution, runs, samplingRate), Endstops/EndstopsManager.cpp:87-92,103,112 (sensors.accelerometers, array table 5) - RRF commit 0ee0de8800 'Moved accelerometers from boards[] to sensors.accelerometers[]', Version.h 3.7.0-rc.1+3";
const ACCEL_MOVED = (member) => `moved to sensors.accelerometers[]${member} in 3.7.0-rc.2 - index it by the M955/M956 P number (RRF commit 0ee0de8800; boards[0]'s entry, ExpansionManager.cpp:53,91 and Platform.cpp:215,282 at 3.7.0-rc.1, is gone)`;
// `3.6.3`: the published `Duet3D/ObjectModel` TypeScript mirror at v3.6.3 declares `move.accelerationTime` and
// `move.usingSCurve` (third-order, S-curve motion control), but RRF 3.6.3 serves neither: `git grep` for the two keys at
// the 3.6.3 tag finds nothing in `src`, and both first appear in `Move::objectModelTable` at 3.7.0-alpha.2
// (RRF `bee83e350`, 2025-08-26, "Fixed errors introduced by merging changes from 3.6-dev"; only builds with
// SUPPORT_S_CURVE, i.e. the Duet 3 MB6HC). Rule 12 ranks RRF's tables first, so they are absent here and the
// lifetime builder dates them `since: 3.7.0-alpha.2`. Found in the D3 line-by-line pass (every other path the schema
// calls present at 3.6.3 whose leaf key RRF 3.6.3 does not serve is a DSF-only key - `plugins`, `sbc`, `httpEndpoints`, ...
// - or an RRF key declared by a macro form the table reader does not match; each was checked by a literal `git grep`).
const THIRD_ORDER_NOT_AT_363 = "RRF serves it from 3.7.0-alpha.2 (Movement/Move.cpp Move::objectModelTable, RRF bee83e350) on boards built with third-order motion control only; absent from RRF 3.6.3 although the Duet3D/ObjectModel v3.6.3 mirror declares it";
const GCOMMAND_NUMBER_SOURCE = "RRF 3.7.0-beta.2 GCodes/RestorePoint.cpp:42 RestorePoint::objectModelTable - { \"gCommandNumber\" }; no such key in the tables at the 3.7.0-beta.1 tag";
const GCOMMAND_NUMBER_NOTE = "RRF serves restore point gCommandNumber from 3.7.0-beta.2 (GCodes/RestorePoint.cpp), not beta.1";
const LOAD_CELL_SOURCE = "RRF 3.7.0-beta.3 Endstops/ZProbe.cpp:99,123-125 ZProbe::objectModelTable (loadCell; force, gramsPerCount, preload, preloadWindow); no such keys in the tables at the 3.7.0-beta.2 tag";
const NO_MS_FILEPOSITION = "RRF does not serve filePosition under motionSystems[].currentMove: MovementState::objectModelTable section 1 (Movement/RawMove.cpp) has no such key at 3.7.0-rc.1 or rc.2, only Move::objectModelTable section 2 does, i.e. move.currentMove.filePosition (RRF commit c8bb141f3, 3.7.0-beta.2); it serves it from 3.7.0 (RRF commit 6039ab7eb4 \"Added filePosition to move.motionSystems[].currentMove\", first in the 3.7.0-rc.2+1 build)";
// The published mirror listed `move.motionSystems[].currentMove.laserPwm` from 3.7.0-beta.1 to rc.2 and dropped it at 3.7.0. RRF never served it: the
// entry sits under `#if 0 // currently the laser support is global, not per motion system` in MovementState::objectModelTable (Movement/RawMove.cpp:82-84 at
// every tag from beta.1 to the 3.7-dev head), so it is removed from those snapshots instead of becoming a "removed in 3.7.0" event for a path no board answered.
const NO_MS_LASERPWM = "RRF does not serve laserPwm under motionSystems[].currentMove: its entry in MovementState::objectModelTable (Movement/RawMove.cpp) is inside `#if 0 // currently the laser support is global, not per motion system` at every tracked tag from 3.7.0-beta.1; the published mirror listed it until 3.7.0-rc.2. Use move.currentMove.laserPwm on a laser machine";
const NO_MS_LASERPWM_ENTRY = { path: "move.motionSystems[].currentMove.laserPwm", note: NO_MS_LASERPWM };
const RRF_SOURCE_OVERLAYS = {
	"3.6.3": {
		add: [],
		remove: [
			{ path: "move.accelerationTime", note: THIRD_ORDER_NOT_AT_363 },
			{ path: "move.usingSCurve", note: THIRD_ORDER_NOT_AT_363 },
		],
	},
	// The mirror lags RRF at three pre-release snapshots; each key below was checked with a literal `git grep` at the tracked tags.
	"3.7.0-beta.1": {
		add: [
			{ path: "boards[].drivers[].config", source: "RRF 3.7.0-beta.1 Movement/StepperDrivers/DriverData.cpp:22 DriverData::objectModelTable - { \"config\", OBJECT_MODEL_FUNC(self, 4) } with its direction and mode members (RRF commit 0bfca0e98 \"Added driver mode and direction setting and DriverData and object model\"); the mirror lists config.direction and config.mode from beta.1 but the container only from rc.1" },
		],
		remove: [
			{ path: "state.restorePoints[].gCommandNumber", note: GCOMMAND_NUMBER_NOTE },
			{ path: "move.motionSystems[].restorePoints[].gCommandNumber", note: GCOMMAND_NUMBER_NOTE },
			NO_MS_LASERPWM_ENTRY,
		],
	},
	"3.7.0-beta.2": {
		add: [
			{ path: "boards[].timeout", source: "RRF 3.7.0-beta.2 CAN/ExpansionManager.cpp:66 ExpansionManager::objectModelTable - { \"timeout\" } (RRF commit e77b50a1e \"Implemented #858\"); absent from the 3.7.0-beta.1 tag" },
			{ path: "move.currentMove.filePosition", source: "RRF 3.7.0-beta.2 Movement/Move.cpp:213 Move::objectModelTable section 2 - { \"filePosition\" } (RRF commit c8bb141f3 \"Added move.currentMove.filePosition\"); the mirror lists it from rc.1" },
			{ path: "state.restorePoints[].gCommandNumber", source: GCOMMAND_NUMBER_SOURCE },
			{ path: "move.motionSystems[].restorePoints[].gCommandNumber", source: GCOMMAND_NUMBER_SOURCE },
		],
		remove: [NO_MS_LASERPWM_ENTRY],
	},
	"3.7.0-beta.3": {
		add: [
			...["", ".force", ".gramsPerCount", ".preload", ".preloadWindow"].map((m) => ({ path: `sensors.probes[].loadCell${m}`, source: LOAD_CELL_SOURCE })),
			{ path: "sensors.filamentMonitors[].agc", source: "RRF 3.7.0-beta.3 FilamentMonitors/RotatingMagnetFilamentMonitor.cpp:35 RotatingMagnetFilamentMonitor::objectModelTable - { \"agc\", OBJECT_MODEL_FUNC_IF(self->haveAgc, ...) } (RRF commit d30c34b0a \"Added AGC data for filament monitors (#756)\"); at the 3.7.0-beta.2 tag the key sat inside #ifdef DUET3_ATE, so no regular build served it" },
			{ path: "sensors.filamentMonitors[].filamentPresent", source: "RRF 3.7.0-beta.3 FilamentMonitors/FilamentMonitor.cpp:54 FilamentMonitor::objectModelTable - { \"filamentPresent\" }; absent from the 3.7.0-beta.2 tag" },
		],
		remove: [NO_MS_LASERPWM_ENTRY],
	},
	"3.7.0-rc.1": {
		add: [],
		remove: [{ path: "move.motionSystems[].currentMove.filePosition", note: NO_MS_FILEPOSITION }, NO_MS_LASERPWM_ENTRY],
	},
	// 3.7.0 stable (read at the 3.7-dev head 86eaac524, 2026-10-05): the motion-system copy of filePosition appears (RRF commit 6039ab7eb4).
	"3.7.0": {
		add: [
			{ path: "move.motionSystems[].currentMove.filePosition", source: "RRF 3.7.1 Movement/RawMove.cpp:82 MovementState::objectModelTable - { \"filePosition\", OBJECT_MODEL_FUNC_IF(GetCurrentMoveFilePosition(...) != noFilePosition, ...) } (RRF commit 6039ab7eb4 \"Added filePosition to move.motionSystems[].currentMove\", first in the 3.7.0-rc.2+1 build); absent from the 3.7.0-rc.2 tag" },
		],
		remove: [],
	},
	// 3.7.1-rc.1 (read at the tag, commit d9ae9425e): the board-0 table loses `maxHeaters` (RRF commit f8c8a1d69 "Fixed issue #1297", Platform/Platform.cpp
	// Platform::objectModelTable - the entry and one slot of the section-0 descriptor go; `git grep '"maxHeaters"' 3.7.1-rc.1 -- src` finds nothing). The mirror (3.7.2-rc.2) still lists it.
	"3.7.1-rc.1": {
		add: [],
		remove: [
			{ path: "boards[].maxHeaters", note: "RRF 3.7.1-rc.1 no longer serves boards[0].maxHeaters (commit f8c8a1d69, Platform/Platform.cpp objectModelTable)" },
		],
	},
	// 3.7.1 is the same here (`git grep '"maxHeaters"' 3.7.1 -- src` finds nothing); the mirror (3.7.3) still lists it.
	"3.7.1": {
		add: [],
		remove: [
			{ path: "boards[].maxHeaters", note: "RRF 3.7.1-rc.1 no longer serves boards[0].maxHeaters (commit f8c8a1d69, Platform/Platform.cpp objectModelTable)" },
		],
	},
	"3.7.0-rc.2": {
		add: [
			{ path: "sensors.accelerometers", array: 1, source: ACCEL_ADD_SOURCE },
			...["orientation", "points", "port", "resolution", "runs", "samplingRate"].map((m) => ({ path: `sensors.accelerometers[].${m}`, source: ACCEL_ADD_SOURCE })),
		],
		remove: [
			{ path: "move.motionSystems[].currentMove.filePosition", note: NO_MS_FILEPOSITION },
			NO_MS_LASERPWM_ENTRY,
			{ path: "boards[].accelerometer", note: ACCEL_MOVED("") },
			...["orientation", "points", "resolution", "runs", "samplingRate"].map((m) => ({ path: `boards[].accelerometer.${m}`, note: ACCEL_MOVED(`.${m}`) })),
		],
	},
};

// RRF's own `ObjectModelEntryFlags::obsolete`. The published `Duet3D/ObjectModel` mirror lists these paths as deprecated at EVERY tracked
// version, including 3.6.3, and its advice at 3.6.3 names keys 3.6.3 does not have (`use move.motionSystems[].nextTool instead`). RRF's own tables
// decide (rule 12) when it starts treating a key as obsolete - a read in an expression prints "obsolete object model field X queried"
// (ExpressionParser.cpp, `Parse`) and `M409` leaves it out unless asked - and for these eleven that begins after 3.6.3: the flag is not on
// the table entry at 3.6.3 or 3.7.0-alpha.2 and is there at every later tag. `git grep -E '"key".*obsolete'` at each tracked tag found it;
// the first tracked build that carries it is alpha.3 (alpha.4 for pressureAdvance), and `since` is the first tracked OBJECT-MODEL version at
// or after that, `3.7.0-beta.1`. The other five deprecations the mirror lists at 3.6.3 are flagged in RRF's tables at 3.6.3 already
// (`tools[].feedForward`, `sensors.probes[].diveHeight`, `sensors.filamentMonitors[].enabled`) or are not RRF-served keys
// (`job.layers[].filament`, `network.interfaces[].signal`), and keep the mirror's date.
const OBSOLETE_SOURCE = (entry, commit, firstBuild) => `RRF 3.7.0-beta.1 ${entry} - ObjectModelEntryFlags::obsolete (RRF ${commit}, first in the ${firstBuild} build; 3.6.3 and 3.7.0-alpha.2 do not flag it); reading it in an expression prints "obsolete object model field ... queried" (GCodes/GCodeBuffer/ExpressionParser.cpp:171-176) and M409 omits it unless asked`;
const RRF_OBSOLETE_FROM = {
	"state.nextTool": { since: "3.7.0-beta.1", source: OBSOLETE_SOURCE("Platform/RepRap.cpp:359", "c4b2b3293", "3.7.0-alpha.3") },
	"state.previousTool": { since: "3.7.0-beta.1", source: OBSOLETE_SOURCE("Platform/RepRap.cpp:363", "c4b2b3293", "3.7.0-alpha.3") },
	"state.restorePoints": { since: "3.7.0-beta.1", source: OBSOLETE_SOURCE("Platform/RepRap.cpp:364", "c4b2b3293", "3.7.0-alpha.3") },
	"move.extruders[].pressureAdvance": { since: "3.7.0-beta.1", source: OBSOLETE_SOURCE("Movement/Move.cpp:304", "3f76f7e1b", "3.7.0-alpha.4") },
	"heat.bedHeaters": { since: "3.7.0-beta.1", source: OBSOLETE_SOURCE("Heating/Heat.cpp:141", "8a1738d02", "3.7.0-alpha.3") },
	"heat.chamberHeaters": { since: "3.7.0-beta.1", source: OBSOLETE_SOURCE("Heating/Heat.cpp:143", "8a1738d02", "3.7.0-alpha.3") },
	"move.printingAcceleration": { since: "3.7.0-beta.1", source: OBSOLETE_SOURCE("Movement/Move.cpp:189", "d6d289afb", "3.7.0-alpha.3") },
	"move.travelAcceleration": { since: "3.7.0-beta.1", source: OBSOLETE_SOURCE("Movement/Move.cpp:196", "d6d289afb", "3.7.0-alpha.3") },
	"move.workplaceNumber": { since: "3.7.0-beta.1", source: OBSOLETE_SOURCE("Movement/Move.cpp:201", "d6d289afb", "3.7.0-alpha.3") },
	"move.rotation": { since: "3.7.0-beta.1", source: OBSOLETE_SOURCE("Movement/Move.cpp:192", "d6d289afb", "3.7.0-alpha.3") },
	"move.virtualEPos": { since: "3.7.0-beta.1", source: OBSOLETE_SOURCE("Movement/Move.cpp:200", "d6d289afb", "3.7.0-alpha.3") },
};

// Paths RRF itself serves that the `@duet3d/objectmodel` package (a DWC/DSF-facing mirror) does not
// declare at all, so neither documentation.json nor the TypeScript source can list them. Found by
// diffing every `OBJECT_MODEL_TABLE` key in RRF's own source against this schema; each is verified
// present in BOTH 3.6.3 and 3.7.0-rc.1 source. Built into RRF's live model
// (`ObjectModelEntryFlags::live`) - `{seqs.heat}` works on a real board.
//  - `seqs`: the sequence numbers DWC/DSF poll to learn which top-level keys changed.
//  - `seqs.reply`/`seqs.volChanges`/`seqs.directories`/`seqs.ledStrips`/`seqs.volumes` exist only on builds
//    with HAS_NETWORKING/HAS_MASS_STORAGE/SUPPORT_LED_STRIPS respectively.
const SEQS_SOURCE = "RRF 3.7.0-rc.2 (RepRap.cpp is byte-identical to 3.7.0-rc.1) and 3.6.3 Platform/RepRap.cpp table 5 (`// 5. seqs`, root key `seqs` at :276/:275)";
const RRF_ONLY_PATHS = [
	{ path: "seqs", source: SEQS_SOURCE },
	...["boards", "directories", "fans", "global", "heat", "inputs", "job", "ledStrips", "move", "network", "reply", "sensors", "spindles", "state", "tools", "volumes"]
		.map((k) => ({ path: `seqs.${k}`, source: SEQS_SOURCE })),
	// An ARRAY of ints (`volChanges[i]`), RepRap.cpp array table 8 "Volume changes" (:230-240).
	{ path: "seqs.volChanges", array: 1, source: SEQS_SOURCE + "; array table 8, Platform/RepRap.cpp:230-240" },
];

// Differences between this script's TS-source-derived path set and 3.7.0-rc.1's real, published
// documentation.json, found by `--validate` and accepted with a reason rather than "fixed" by
// special-casing the parser into fragility. Each is `path: reason`.
const KNOWN_DERIVATION_GAPS = {
	// `global` is `ModelDictionary<any>` - genuinely dynamic user/global variables with no fixed
	// shape, so there is nothing under it to derive. Real documentation.json agrees (only the bare
	// "global" key, no "global.*"/"global[]" children) - not actually a gap, listed for clarity.

	// Fields real, declared in source, genuinely absent from real documentation.json's 691 entries,
	// with no comment or marker in source explaining why - an upstream documentation gap in
	// Duet3D/ObjectModel itself (confirmed by reading each field's own declaration directly), not
	// something this parser can detect from source. Each is still a REAL, live object-model path
	// (querying `{boards[0].drivers[0].status}` on a real board works) - `objectModelPath()` would
	// report these as unknown when they genuinely aren't, which is the honest cost of deriving from
	// source for a version with no documentation.json at all, recorded rather than hidden.
	"boards[].drivers[].status": "declared in Driver.ts, no comment explaining the omission from docs",
	"move.keepout[].active": "declared in KeepoutZone.ts, no comment explaining the omission from docs",
	"boards[].directDisplay.screen.colourBits": "declared in DirectDisplayScreenBase.ts, no comment explaining the omission",
	"boards[].directDisplay.screen.height": "declared in DirectDisplayScreenBase.ts, no comment explaining the omission",
	"boards[].directDisplay.screen.spiFreq": "declared in DirectDisplayScreenBase.ts, no comment explaining the omission",
	"boards[].directDisplay.screen.width": "declared in DirectDisplayScreenBase.ts, no comment explaining the omission",
	// Unlike the others in this group, this one IS explained: it's deprecated ("use rssi instead", in
	// deprecations.json at every tracked version) - documentation.json's own main listing appears to
	// exclude deprecated paths entirely, even though the path is still real (the schema-building step
	// in `build()` unions documentation.json's keys with deprecations.json's for exactly this reason,
	// so this is only a gap for `--validate`'s single-version snapshot check, not for the real schema).
	"boards[].drivers[].closedLoop.currentFraction.avg": "RRF's own table has it (Movement/StepperDrivers/DriverData.cpp:28-29), the docs list only the parent",
	"boards[].drivers[].closedLoop.currentFraction.max": "RRF's own table has it (Movement/StepperDrivers/DriverData.cpp:28-29), the docs list only the parent",
	"boards[].drivers[].closedLoop.positionError.max": "RRF's own table has it (Movement/StepperDrivers/DriverData.cpp:33-36), the docs list only the parent",
	"boards[].drivers[].closedLoop.positionError.rms": "RRF's own table has it (Movement/StepperDrivers/DriverData.cpp:33-36), the docs list only the parent",
	"network.interfaces[].signal": "deprecated (\"use rssi instead\") - documentation.json's main listing excludes deprecated paths",

	// A nested-object field's OWN bare key (its container's one-line summary) is sometimes present in
	// real docs (e.g. "fans[].thermostatic") and sometimes absent even though its CHILDREN are fully
	// documented (e.g. "boards[].drivers[].closedLoop.currentFraction" exists but bare
	// "boards[].drivers[].closedLoop" doesn't). This is NOT explained by a JSDoc comment on the field
	// (checked directly: neither "accelerometer" on Board nor "thermostatic" on Fan - both of which DO
	// get a bare key - has one either), so it isn't something derivable from this TS source tree at
	// all; documentation.json's summaries must be curated independently of the class declarations.
	// Same category as the fields above: `path[].currentFraction` etc. are still correctly present
	// either way, just not the bare parent key itself - a presentation gap, not a path-existence one.
	"boards[].drivers[].closedLoop": "bare-key presence isn't derivable from source - see the note above this table",
	"boards[].drivers[].config": "bare-key presence isn't derivable from source - see the note above this table",
	"move.keepout[].coords": "bare-key presence isn't derivable from source - see the note above this table",
};

function listTsFiles(dir) {
	const out = [];
	for (const name of readdirSync(dir)) {
		const full = join(dir, name);
		const st = statSync(full);
		if (st.isDirectory()) {
			out.push(...listTsFiles(full));
		} else if (name.endsWith(".ts") && !name.endsWith(".d.ts")) {
			out.push(full);
		}
	}
	return out;
}

/**
 * Finds every `export class Name [extends Base] { ... }` in one file's text, returning each with its
 * own declared fields (name -> raw TS type text) - inherited fields are resolved later, once every
 * file has been parsed and every class name is known. Brace-depth tracking (not a one-line regex)
 * is what lets this skip method/constructor/getter bodies (`PluginManifest`'s constructor nests
 * `Object.defineProperty(...)` object-literal argument braces three deep) without misreading a
 * `case X: return y;` or `get(): T { ... }` line as a field declaration.
 */
function parseClasses(text) {
	const classes = [];
	// `export default class Name extends Base {` (used by e.g. `boards/Driver.ts`, `move/KeepoutZone.ts`)
	// needs its own alternative - "default" sits between "export" and "class" only in that form.
	const classHeaderRe = /export\s+(?:default\s+)?(?:abstract\s+)?class\s+(\w+)(?:\s+extends\s+(\w+))?/g;
	let m;
	while ((m = classHeaderRe.exec(text)) !== null) {
		const name = m[1];
		const extendsName = m[2] ?? null;
		const braceStart = text.indexOf("{", classHeaderRe.lastIndex);
		if (braceStart === -1) continue;
		// Walk forward from the class's own opening brace to its matching close, tracking depth so a
		// nested method/object-literal brace never gets mistaken for the class's own closing brace.
		let depth = 1;
		let i = braceStart + 1;
		const bodyStart = i;
		while (i < text.length && depth > 0) {
			const c = text[i];
			if (c === "{") depth++;
			else if (c === "}") depth--;
			i++;
		}
		const bodyEnd = i - 1;
		const body = text.slice(bodyStart, bodyEnd);
		classes.push({ name, extends: extendsName, fields: parseTopLevelFields(body) });
	}
	return classes;
}

/**
 * Removes every method/constructor/getter/setter BODY from a class body's text (header included),
 * repeatedly, so what remains is only property declarations (and blank lines/comments). Necessary
 * because a naive whole-body regex for `name: type = ...;` also matches object-literal keys INSIDE a
 * method body one level down - `PluginManifest`'s constructor defines `id`/`name` via
 * `Object.defineProperty(this, "id", { enumerable: true, get() {...}, set(value) {...} })`, whose
 * `enumerable: true`/`get(): string { return id; }` lines look exactly like field declarations to a
 * regex that isn't actually tracking brace depth. A method-like header is `[modifiers] name(...)
 * [: ReturnType] {` (covers `constructor(...) {`, `toString(): string {`, `get(): string {`,
 * `update(jsonElement: any): IModelObject | null {`); its matching `}` is found the same
 * depth-counting way `parseClasses` finds a class's own closing brace.
 */
function stripMethodBodies(body) {
	const methodHeaderRe = /(?:public\s+|private\s+|protected\s+|static\s+|override\s+|async\s+|get\s+|set\s+)*\w+\s*\([^()]*\)\s*(?::\s*[^{;]+)?\{/g;
	let result = body;
	for (;;) {
		methodHeaderRe.lastIndex = 0;
		const m = methodHeaderRe.exec(result);
		if (m === null) break;
		const braceStart = m.index + m[0].length - 1; // the header's own trailing "{"
		let depth = 1;
		let i = braceStart + 1;
		while (i < result.length && depth > 0) {
			if (result[i] === "{") depth++;
			else if (result[i] === "}") depth--;
			i++;
		}
		result = result.slice(0, m.index) + result.slice(i);
	}
	return result;
}

/**
 * Within one class body's text (after `stripMethodBodies`), finds instance field declarations -
 * `name: Type = ...;` or `readonly name: Type = ...;`. `static` fields are skipped entirely (not
 * just ignored-as-a-modifier): they are class-level metadata, not per-instance object-model data -
 * `ModelObject`'s own `static readonly resetsMissingProperties: boolean = true;` is exactly the kind
 * of field that would otherwise wrongly appear under every single class's own path.
 */
function parseTopLevelFields(body) {
	const stripped = stripMethodBodies(body);
	const fields = new Map();
	// From ObjectModel v3.7.3 a field may carry decorators (`@live`, `@verbose`, `@obsolete`) before its name.
	const fieldStartRe = /(?:^|\n)[ \t]*((?:@\w+(?:\([^()]*\))?\s+|public\s+|private\s+|protected\s+|readonly\s+|override\s+|static\s+)*)(\w+)\s*:\s*/g;
	let m;
	while ((m = fieldStartRe.exec(stripped)) !== null) {
		const modifiers = m[1];
		const fieldName = m[2];
		if (/\bstatic\b/.test(modifiers)) continue;
		if (["constructor", "get", "set"].includes(fieldName)) continue;
		let i = fieldStartRe.lastIndex;
		// Read the type text up to the first `=` or `;` at THIS statement's own depth 0 (a generic's
		// `<...>` doesn't add bracket depth, so only `(){}[]` are tracked - a type text never
		// legitimately contains an unmatched paren/brace/bracket of its own in this codebase, now
		// that method bodies are already stripped out).
		let depth = 0;
		let typeEnd = -1;
		for (let j = i; j < stripped.length; j++) {
			const c = stripped[j];
			if (c === "(" || c === "{" || c === "[") depth++;
			else if (c === ")" || c === "}" || c === "]") depth--;
			else if (depth === 0 && (c === "=" || c === ";")) {
				typeEnd = j;
				break;
			}
		}
		if (typeEnd === -1) continue;
		const rawType = stripped.slice(i, typeEnd).trim();
		// A field can be declared once as a type (possibly re-stated after a constructor sets it up,
		// e.g. `Board`'s fields are declared once, after the constructor) - first declaration wins,
		// matching how these files are actually written (no duplicate declarations observed).
		if (!fields.has(fieldName)) fields.set(fieldName, rawType);
	}
	return fields;
}

/** Every class found across the whole source tree, keyed by name, with its OWN (non-inherited) fields. */
function collectClasses(srcDir) {
	const byName = new Map();
	for (const file of listTsFiles(srcDir)) {
		const text = readFileSync(file, "utf-8");
		for (const cls of parseClasses(text)) {
			// A name can appear once per file at most in this codebase; if the same class name were
			// ever declared in two files, the later one silently winning would be a real bug - so fail
			// loudly instead of guessing which is authoritative.
			if (byName.has(cls.name)) {
				throw new Error(`class "${cls.name}" declared more than once (also in a file already processed)`);
			}
			byName.set(cls.name, cls);
		}
	}
	return byName;
}

/** A class's full field set, own + inherited (walking `extends` up to `ModelObject`/an unknown base). */
function resolveFields(className, classes, memo = new Map()) {
	if (memo.has(className)) return memo.get(className);
	const cls = classes.get(className);
	if (cls === undefined) return new Map();
	const fields = new Map();
	if (cls.extends !== null && classes.has(cls.extends)) {
		for (const [k, v] of resolveFields(cls.extends, classes, memo)) fields.set(k, v);
	}
	for (const [k, v] of cls.fields) fields.set(k, v);
	memo.set(className, fields);
	return fields;
}

/**
 * Reverse-`extends` index: className -> every class that (directly) extends it. Needed because a
 * field typed as a base class is, at runtime, actually one of several concrete subclasses chosen
 * polymorphically - `Board`'s `boards[]` entries are really `MainBoard` (index 0) or `ExpansionBoard`
 * (every other index) depending on position (`boards/index.ts`'s own `getBoard(index)` factory);
 * `Move.kinematics`'s field type `Kinematics` is actually whichever of `CoreKinematics`/
 * `DeltaKinematics`/`HangprinterKinematics`/`ScaraKinematics`/`PolarKinematics` the machine is
 * configured for (`move/kinematics/index.ts`'s `getKinematics(name)`); filament monitor types
 * (`Duet3DFilamentMonitor`/`LaserFilamentMonitor`/...) work the same way. `documentation.json`
 * doesn't pick one variant - it documents the UNION of every variant's own fields at that position
 * (confirmed directly: real `move.kinematics.*` includes delta-only fields like `towers`/
 * `deltaRadius` AND polar/hangprinter-only fields side by side), so `fieldsForPosition` below unions
 * a class's own resolved fields with every transitive subclass's own resolved fields.
 */
function buildSubclassIndex(classes) {
	const index = new Map();
	for (const cls of classes.values()) {
		if (cls.extends === null) continue;
		if (!index.has(cls.extends)) index.set(cls.extends, []);
		index.get(cls.extends).push(cls.name);
	}
	return index;
}

function allDescendants(className, subclassIndex, seen = new Set()) {
	for (const child of subclassIndex.get(className) ?? []) {
		if (seen.has(child)) continue;
		seen.add(child);
		allDescendants(child, subclassIndex, seen);
	}
	return seen;
}

// The universal object-model base. Every class in the tree ultimately extends this, so it must never
// itself be treated as a polymorphic-dispatch "family root" - doing so would union every class in the
// whole codebase together (see `findFamilyRoot`'s doc comment for why this matters).
const UNIVERSAL_BASE_CLASSES = new Set(["ModelObject"]);

/**
 * Walks UP from `className` through `extends` to find the highest ancestor that isn't
 * `UNIVERSAL_BASE_CLASSES` - the shared root of `className`'s whole polymorphic-dispatch family.
 * Needed because the class ACTUALLY declared as a field's type is sometimes itself just one sibling
 * in that family, not the family's own base: `Move.kinematics`'s declared type is `Kinematics`, but
 * `Kinematics`'s siblings `CoreKinematics`/`DeltaKinematics`/`HangprinterKinematics`/
 * `PolarKinematics`/`ScaraKinematics` all extend `KinematicsBase` directly too, alongside (not below)
 * `Kinematics` - so unioning only `Kinematics`'s own descendants (there are none) would miss all of
 * them. Walking up to the shared `KinematicsBase` root first, then unioning ITS full descendant tree,
 * is what actually reaches every real variant.
 */
function findFamilyRoot(className, classes) {
	let current = className;
	for (;;) {
		const cls = classes.get(current);
		if (cls === undefined || cls.extends === null) return current;
		if (UNIVERSAL_BASE_CLASSES.has(cls.extends) || !classes.has(cls.extends)) return current;
		current = cls.extends;
	}
}

/**
 * The full field set to recurse into AT this class position: every field name declared anywhere in
 * `className`'s whole polymorphic-dispatch family (its family root, plus every transitive descendant
 * of that root - see `findFamilyRoot`'s doc comment for why the root, not `className` itself, is
 * where the descendant search has to start), mapped to the SET of every distinct raw type text seen
 * for that field name across the family - not just one. Two sibling subclasses can (and do) declare
 * the SAME field name with COMPLETELY UNRELATED types: `LaserFilamentMonitor.calibrated:
 * LaserFilamentMonitorCalibrated` vs. `PulsedFilamentMonitor.calibrated:
 * PulsedFilamentMonitorCalibrated` vs. `RotatingMagnetFilamentMonitor.calibrated:
 * RotatingMagnetFilamentMonitorCalibrated` - three distinct classes, sharing no base of their own,
 * all reachable at `sensors.filamentMonitors[].calibrated`. Collapsing this to "first type found
 * wins" (an earlier version of this function did exactly that) silently drops whichever variants'
 * fields aren't the one kept - `buildPaths` recurses into every type in the set, so all of them
 * contribute their own children at the same path.
 */
function fieldsForPosition(className, classes, subclassIndex, memo) {
	const key = `pos:${className}`;
	if (memo.has(key)) return memo.get(key);
	const root = findFamilyRoot(className, classes);
	const family = new Set([root, ...allDescendants(root, subclassIndex)]);
	const fields = new Map();
	for (const member of family) {
		for (const [k, v] of resolveFields(member, classes, memo)) {
			if (!fields.has(k)) fields.set(k, new Set());
			fields.get(k).add(v);
		}
	}
	memo.set(key, fields);
	return fields;
}

/**
 * Classes whose own sub-fields are never reported as separate paths, even though they are genuine
 * `ModelObject` subclasses with their own declared fields - each is rendered as one opaque value in
 * the real object model, not decomposed. Confirmed by absence from real `documentation.json`:
 *  - `DriverId` (`board`/`driver`) renders as a single formatted string like `"0.0"`
 *    (`DriverId.toString()`), matching this package's own `dictionary`'s `driverId` `ParamKind` - a
 *    whole-value kind, not a nested object.
 *
 * NOT a leaf, although real `documentation.json` lists `boards[].drivers[].closedLoop.currentFraction`
 * and `.positionError` without their `avg`/`max`/`rms` children: RRF's own table has them
 * (`Movement/StepperDrivers/DriverData.cpp:28-36`, groups 2 and 3, present at 3.6.3 and 3.7.0-rc.1
 * alike), so `{boards[0].drivers[0].closedLoop.currentFraction.avg}` is a real path the docs omit -
 * the same kind of gap as `KNOWN_DERIVATION_GAPS` below.
 */
const LEAF_CLASSES = new Set(["DriverId"]);

/**
 * Top-level object-model fields real `documentation.json` omits entirely, confirmed by direct
 * absence (zero `messages*` keys in the real 691-entry list) rather than assumed: `messages` is a
 * transient, write-only notification queue (`ObjectModel.ts`'s own comment: "must be manually
 * cleared after updates") that isn't part of the persistent, queryable model surface the docs cover.
 */
const ROOT_EXCLUDED_FIELDS = new Set(["messages"]);

/**
 * Classifies one field's raw TS type text into what it means for path-building:
 *  - `object`: a nested class instance (`SBC | null`, `readonly cpu: CPU`) - dot-path, recurse.
 *  - `array`: `ModelCollection<X>`/`ModelDictionary<X>` of a KNOWN class X - `[]`-path, recurse into X
 *    (a `ModelDictionary` renders the same as a `ModelCollection` in documentation.json - confirmed
 *    directly: `plugins`/`plugins[].id` for the dictionary-of-Plugin `plugins` field).
 *  - `leaf`: everything else - primitives, enums, `Array<primitive>`, `ModelSet<...>` (a set of
 *    primitive/enum values), `Map<...>` (an untyped dictionary, e.g. `PluginManifest.data`),
 *    `ModelDictionary<any>` (e.g. `global` - genuinely dynamic, no fixed shape to recurse into).
 */
function classifyField(rawType, classes) {
	const stripped = rawType.replace(/\s*\|\s*(null|undefined)\b/g, "").replace(/\b(null|undefined)\s*\|\s*/g, "").trim();
	const collectionMatch = /^Model(?:Collection|Dictionary)<\s*([\w.]+)\s*(?:\|.*)?>$/.exec(stripped);
	if (collectionMatch) {
		const inner = collectionMatch[1];
		return classes.has(inner) && !LEAF_CLASSES.has(inner) ? { kind: "array", className: inner } : { kind: "leaf" };
	}
	if (/^(ModelSet|Array|Map)</.test(stripped)) return { kind: "leaf" };
	const bareMatch = /^(\w+)$/.exec(stripped);
	if (bareMatch && classes.has(bareMatch[1]) && !LEAF_CLASSES.has(bareMatch[1])) return { kind: "object", className: bareMatch[1] };
	return { kind: "leaf" };
}

/**
 * How many times a field's own value can be indexed: `Array<number>`/`number[]` and every
 * `ModelCollection`/`ModelDictionary`/`ModelSet` is 1, `Array<Array<number>>` is 2, anything else 0.
 * This is what makes `sensors.probes[0].offsets[0]` (a leaf array - no `offsets[].x` children to imply
 * it) and `heat.heaters[0]` (an element with no path of its own in documentation.json, only its
 * children) valid: `objectModelPath` accepts `P[]` (`P[][]`...) when `P`'s recorded depth allows it.
 */
function arrayDepthOf(rawType) {
	let t = rawType.replace(/\s*\|\s*(null|undefined)\b/g, "").replace(/\b(null|undefined)\s*\|\s*/g, "").trim();
	let depth = 0;
	for (;;) {
		let m = /^(?:Model(?:Collection|Dictionary|Set)|Array)<([\s\S]*)>$/.exec(t);
		if (m) { depth++; t = m[1].replace(/\s*\|[\s\S]*$/, "").trim(); continue; }
		m = /^([\s\S]*)\[\]$/.exec(t);
		if (m) { depth++; t = m[1].trim(); continue; }
		break;
	}
	return depth;
}

/**
 * DFS from a class's resolved fields to every path under it, `[]` for each array/dictionary hop,
 * `.` for each nested-object hop - matching `documentation.json`'s own normalisation exactly (task 07
 * uses the same convention for expression paths). `ancestry` guards against infinite recursion on a
 * cyclic class graph (not observed in this codebase, but cheap to guard) - it is the chain of class
 * names currently open on this DFS branch, not a global "already visited" set, since the same class
 * legitimately appears under many different sibling paths (e.g. `MinMaxCurrent` under `mcuTemp`,
 * `v12` and `vIn` on `Board`).
 */
function buildPaths(className, prefix, classes, subclassIndex, memo, ancestry, out, arrays) {
	if (ancestry.has(className)) return; // cyclic type graph guard - not expected, cheap to have
	const fields = fieldsForPosition(className, classes, subclassIndex, memo);
	const nextAncestry = new Set(ancestry).add(className);
	for (const [fieldName, rawTypes] of [...fields.entries()].sort(([a], [b]) => (a < b ? -1 : 1))) {
		if (prefix === "" && ROOT_EXCLUDED_FIELDS.has(fieldName)) continue;
		const path = prefix === "" ? fieldName : `${prefix}.${fieldName}`;
		out.add(path);
		const depth = Math.max(...[...rawTypes].map(arrayDepthOf));
		if (depth > 0) arrays.set(path, Math.max(arrays.get(path) ?? 0, depth));
		// A field name can have MORE THAN ONE distinct type across a polymorphic family (see
		// `fieldsForPosition`'s doc comment) - recurse into every one of them at the same path, so
		// e.g. all three FilamentMonitor variants' own "calibrated" fields contribute their children.
		for (const rawType of rawTypes) {
			const info = classifyField(rawType, classes);
			if (info.kind === "object") {
				buildPaths(info.className, path, classes, subclassIndex, memo, nextAncestry, out, arrays);
			} else if (info.kind === "array") {
				// The bare `path[]` itself is never a separate documented key - only `path` (the
				// collection/dictionary as a whole, e.g. "fans") and `path[].<child>` are (confirmed
				// directly: real documentation.json has "fans" and "fans[].actualValue" but no "fans[]").
				buildPaths(info.className, `${path}[]`, classes, subclassIndex, memo, nextAncestry, out, arrays);
			}
		}
	}
}

/** The full derived path set (and every path's array depth - see `arrayDepthOf`) for one `Duet3D/ObjectModel`
 *  source tree, rooted at its `ObjectModel` class. */
function derivePathsFromSource(srcDir) {
	const classes = collectClasses(srcDir);
	if (!classes.has("ObjectModel")) throw new Error(`no "ObjectModel" class found under ${srcDir}`);
	const subclassIndex = buildSubclassIndex(classes);
	const memo = new Map();
	const out = new Set();
	const arrays = new Map();
	buildPaths("ObjectModel", "", classes, subclassIndex, memo, new Set(), out, arrays);
	return { paths: out, arrays };
}

// The versions this schema actually carries object-model path data for - `VERSIONS_IN_WINDOW` minus
// `NO_OM_SOURCE_AVAILABLE`, kept in the same order (oldest first; `objectModelChanges` walks this
// array positionally, not by re-parsing version strings - task 11's own decision 1 already fixed the
// order by hand once).
const TRACKED_VERSIONS = VERSIONS_IN_WINDOW.filter((v) => !NO_OM_SOURCE_AVAILABLE.has(v));

/** The path set of a version RRF_TABLE_DERIVED covers, from its neighbours' (see the comment on RRF_TABLE_DERIVED). */
function derivePathsBetween(version, before, after) {
	const decisions = RRF_TAG_DECISIONS[version] ?? { present: [], absent: [] };
	const presentPaths = new Set(decisions.present.map((d) => d.path));
	const absentPaths = new Set(decisions.absent.map((d) => d.path));
	const paths = new Set();
	const defaults = [];
	for (const p of new Set([...before.paths, ...after.paths])) {
		const a = before.paths.has(p);
		const b = after.paths.has(p);
		let present;
		if (a === b) present = a;
		else {
			present = a; // gone by `after`: present; added by `after`: absent
			if (presentPaths.has(p)) present = true;
			else if (absentPaths.has(p)) present = false;
			else defaults.push({ path: p, present, direction: a ? "gone" : "added" });
		}
		if (present) paths.add(p);
	}
	for (const p of presentPaths) if (!before.paths.has(p) && !after.paths.has(p)) throw new Error(`${version}: decision names ${p}, which neither neighbour has`);
	const arrays = new Map([...after.arrays, ...before.arrays]);
	return { paths, arrays, defaults };
}

/** Fails when RRF's tables at `version` contradict a default `derivePathsBetween` took (see RRF_TABLE_DERIVED). */
function checkTableEvidence(version, beforeVersion, defaults) {
	const clone = defaultRrfClone();
	if (!existsSync(clone)) {
		console.log(`note: no RRF clone at ${clone} - skipping the table-evidence check for ${version} (set RRF_CLONE)`);
		return;
	}
	const atVersion = tableKeysAt(clone, version);
	const atBefore = tableKeysAt(clone, beforeVersion);
	const bad = [];
	for (const d of defaults) {
		const leaf = d.path.replace(/(\[\])+$/, "").split(".").pop().replace(/\[\]$/g, "");
		const now = (atVersion.get(leaf) ?? []).length;
		const was = (atBefore.get(leaf) ?? []).length;
		if (d.direction === "added" && now > was) bad.push(`${d.path}: defaulted to absent at ${version}, but the "${leaf}" key has ${now} table entries there against ${was} at ${beforeVersion}`);
	}
	if (bad.length > 0) throw new Error(`table evidence contradicts a default - decide each in RRF_TAG_DECISIONS:\n  ${bad.join("\n  ")}`);
}

/** One tracked version's known paths (documentation.json's keys UNIONED with deprecations.json's -
 *  a deprecated path can disappear from documentation.json's own listing while still being a real,
 *  queryable path; see docs/tasks/11-object-model-schema.md's Findings, "network.interfaces[].signal"
 *  is deprecated at every tracked version yet absent from every tracked version's documentation.json)
 *  plus that version's own deprecation messages, keyed by path. */
async function pathsForVersion(version, workDir) {
	// Every tracked version's npm package (even one with no documentation.json) DOES have
	// deprecations.json (confirmed directly - see Findings), so it's always fetched, regardless of
	// which path-list source (documentation.json or the TS-source deriver) this version needs.
	const pkgDir = join(workDir, `pkg-${version}`);
	mkdirSync(pkgDir, { recursive: true });
	execFileSync("npm", ["pack", `@duet3d/objectmodel@${NPM_PACKAGE_FOR[version] ?? version}`, "--silent"], { cwd: pkgDir, stdio: "inherit", shell: true });
	const tarball = readdirSync(pkgDir).find((f) => f.endsWith(".tgz"));
	execFileSync("tar", ["xzf", tarball], { cwd: pkgDir });
	const distDir = join(pkgDir, "package", "dist");
	const deprecations = new Map(Object.entries(JSON.parse(readFileSync(join(distDir, "deprecations.json"), "utf-8"))));

	let docPaths;
	let arrays = new Map();
	if (version in DERIVE_FROM_TS_SOURCE) {
		const srcWorkDir = join(workDir, `src-${version}`);
		mkdirSync(srcWorkDir, { recursive: true });
		const srcDir = fetchObjectModelTag(DERIVE_FROM_TS_SOURCE[version], srcWorkDir);
		const derived = derivePathsFromSource(srcDir);
		docPaths = derived.paths;
		arrays = derived.arrays;
	} else {
		docPaths = new Set(Object.keys(JSON.parse(readFileSync(join(distDir, "documentation.json"), "utf-8"))));
		if (version in UNION_TS_SOURCE) {
			// documentation.json is a curated summary that leaves real, declared fields out (see
			// KNOWN_DERIVATION_GAPS); where a source tag exists for this version, the declared fields are the
			// more complete truth, so they are added to it (never subtracted from it).
			const srcWorkDir = join(workDir, `src-${version}`);
			mkdirSync(srcWorkDir, { recursive: true });
			const derived = derivePathsFromSource(fetchObjectModelTag(UNION_TS_SOURCE[version], srcWorkDir));
			for (const p of derived.paths) docPaths.add(p);
			arrays = derived.arrays;
		}
	}
	for (const { path, array } of RRF_ONLY_PATHS) {
		docPaths.add(path);
		if (array !== undefined) arrays.set(path, array);
	}
	const overlay = RRF_SOURCE_OVERLAYS[version];
	if (overlay !== undefined) {
		for (const { path, array } of overlay.add) {
			docPaths.add(path);
			if (array !== undefined) arrays.set(path, array);
		}
		for (const { path } of overlay.remove) {
			docPaths.delete(path);
			deprecations.delete(path);
		}
	}

	// Union with deprecations.json's own keys: a deprecated path can vanish from documentation.json's
	// main listing while still being a real, queryable path (see Findings on
	// "network.interfaces[].signal") - deprecations.json is the tie-breaker that keeps it "known".
	const paths = new Set([...docPaths, ...deprecations.keys()]);
	return { paths, deprecations, arrays };
}

/**
 * Builds the per-path lifetime table: for every path seen in ANY tracked version, the first tracked
 * version it's present in (`since`, omitted when that's the very first tracked version - task 11's
 * own convention) and, if it's missing from every tracked version from some point on, the last
 * tracked version it was still present in (`until`). A path present, then absent, then present again
 * across our small, sparse set of tracked snapshots (5 points across ~1 RRF release cycle) would need
 * more than one `{since, until}` span to describe correctly - `MULTI_SPAN_PATHS` below is where that
 * would be flagged loudly rather than silently collapsed into one wrong span; it is empty, meaning
 * this never actually happened across the versions this schema tracks.
 */
function buildLifetimes(perVersionData) {
	const allPaths = new Set();
	for (const { paths } of perVersionData) for (const p of paths) allPaths.add(p);

	// A path's lifetime is modelled as ONE {since?, until?} span - first tracked appearance to last -
	// per the task's own schema sketch. A path that's present, then MISSING from one or more
	// intermediate tracked versions' own path list, then present again, doesn't get a second span:
	// every such case found (see docs/tasks/11-object-model-schema.md's Findings) is a "family union"
	// path - a polymorphic field like `move.kinematics.towers` (delta-kinematics-only) or
	// `sensors.filamentMonitors[].calibrated.mmPerRev` (one monitor-variant-only) - and every one of
	// them is a path this same investigation already found real documentation.json to be
	// INCOMPLETE about elsewhere (`boards[].drivers[].status`, `move.keepout[].active`, etc., absent
	// from even the newest tracked version's own docs with no source-level explanation). Treating an
	// intermediate absence as "genuinely removed, then re-added" would be reporting an upstream
	// documentation gap as an RRF behaviour change; treating it as "still present, just undocumented
	// at that one snapshot" is the reading that matches every other gap this same script found. Any
	// path this affects is logged (not thrown on) so it stays visible without failing the whole build.
	const filledGapPaths = [];
	const lifetimes = new Map();
	for (const path of allPaths) {
		const presence = perVersionData.map(({ paths }) => paths.has(path));
		const firstTrue = presence.indexOf(true);
		const lastTrue = presence.lastIndexOf(true);
		if (presence.slice(firstTrue, lastTrue + 1).includes(false)) filledGapPaths.push(path);
		const entry = {};
		if (firstTrue > 0) entry.since = TRACKED_VERSIONS[firstTrue];
		if (lastTrue < presence.length - 1) entry.until = TRACKED_VERSIONS[lastTrue];
		lifetimes.set(path, entry);
	}
	if (filledGapPaths.length > 0) {
		console.log(`${filledGapPaths.length} path(s) missing from one or more intermediate tracked versions' own path list, treated as continuously present (see buildLifetimes's own doc comment):`);
		for (const p of filledGapPaths.sort()) console.log(`  ${p}`);
	}

	// Deprecation: the path's LATEST message (from the most recent tracked version that has one) and
	// the EARLIEST tracked version it was already deprecated in.
	for (const path of allPaths) {
		let since = null;
		let message = null;
		for (let i = 0; i < perVersionData.length; i++) {
			const msg = perVersionData[i].deprecations.get(path);
			if (msg !== undefined) {
				if (since === null) since = TRACKED_VERSIONS[i];
				message = msg;
			}
		}
		if (message !== null) {
			const rrf = RRF_OBSOLETE_FROM[path];
			if (rrf !== undefined) {
				if (TRACKED_VERSIONS.indexOf(rrf.since) < 0) throw new Error(`RRF_OBSOLETE_FROM ${path}: ${rrf.since} is not a tracked version`);
				if (TRACKED_VERSIONS.indexOf(rrf.since) > TRACKED_VERSIONS.indexOf(since)) since = rrf.since;
			}
			lifetimes.get(path).deprecated = { since, message, ...(rrf !== undefined ? { source: rrf.source } : {}) };
		} else if (path in RRF_OBSOLETE_FROM) {
			throw new Error(`RRF_OBSOLETE_FROM names ${path}, which no tracked version's deprecations.json lists`);
		}
	}

	return lifetimes;
}

async function build() {
	const workDir = mkdtempSync(join(tmpdir(), "dwc-gcode-core-om-build-"));
	try {
		const perVersionData = [];
		for (const version of TRACKED_VERSIONS) {
			if (RRF_TABLE_DERIVED.has(version)) {
				perVersionData.push(null); // derived below, once its neighbours are known
				continue;
			}
			console.log(`Fetching object-model data for ${version} ...`);
			perVersionData.push(await pathsForVersion(version, workDir));
		}
		for (let i = 0; i < TRACKED_VERSIONS.length; i++) {
			if (perVersionData[i] !== null) continue;
			const version = TRACKED_VERSIONS[i];
			console.log(`Deriving object-model data for ${version} from its neighbours and RRF's own tables ...`);
			const before = perVersionData[i - 1];
			const after = perVersionData[i + 1];
			const derived = derivePathsBetween(version, before, after);
			checkTableEvidence(version, TRACKED_VERSIONS[i - 1], derived.defaults);
			// deprecations.json exists for every version's npm package (see pathsForVersion); the deprecation set of a
			// derived version is its newer neighbour's, restricted to paths that exist at it.
			const deprecations = new Map([...after.deprecations].filter(([p]) => derived.paths.has(p)));
			perVersionData[i] = { paths: derived.paths, deprecations, arrays: derived.arrays };
		}
		const lifetimes = buildLifetimes(perVersionData);
		const paths = [...lifetimes.keys()].sort();

		// How many times each path's own value can be indexed (`arrayDepthOf`): from the newest tracked
		// version that has type information for it, falling back to "1 if it has `path[].child` children"
		// for a path only a documentation.json-only version lists.
		const pathSet = new Set(paths);
		const arrayDepth = new Map();
		for (const p of paths) {
			let depth = 0;
			for (let i = perVersionData.length - 1; i >= 0 && depth === 0; i--) depth = perVersionData[i].arrays.get(p) ?? 0;
			if (depth === 0 && paths.some((q) => q.startsWith(`${p}[]`))) depth = 1;
			if (depth > 0) arrayDepth.set(p, depth);
		}
		const sourceOf = new Map(RRF_ONLY_PATHS.map((e) => [e.path, e.source]));
		const noteOf = new Map();
		for (const overlay of Object.values(RRF_SOURCE_OVERLAYS)) {
			for (const e of overlay.add) sourceOf.set(e.path, e.source);
			for (const e of overlay.remove) noteOf.set(e.path, e.note);
		}
		for (const e of RRF_ONLY_PATHS) if (!pathSet.has(e.path)) throw new Error(`RRF-only path ${e.path} didn't make it into the schema`);
		const entryFor = (p) => ({
			path: p,
			...lifetimes.get(p),
			...(arrayDepth.has(p) ? { array: arrayDepth.get(p) } : {}),
			...(sourceOf.has(p) ? { source: sourceOf.get(p) } : {}),
			...(noteOf.has(p) ? { note: noteOf.get(p) } : {}),
		});

		mkdirSync(OUT_DIR, { recursive: true });

		const versionsHeader = `/**
 * RRF release <-> @duet3d/objectmodel version mapping (task 11, docs/tasks/11-object-model-schema.md).
 * GENERATED by scripts/build-om-schema.mjs - do not hand-edit.
 */

export interface ObjectModelVersionInfo {
	/** RRF/npm version string, e.g. "3.6.3". Exact match between an RRF git tag and an
	 *  @duet3d/objectmodel npm version - see the generator script's own VERSIONS_IN_WINDOW. */
	version: string;
	/** False when no object-model path data exists for this version (none at present: "3.7.0-alpha.2"'s is derived
	 *  from its neighbours and RRF's own tables, see the generator's RRF_TABLE_DERIVED) - objectModelPath and
	 *  objectModelChanges never accept such a version as an endpoint. */
	hasData: boolean;
}

export const OBJECT_MODEL_VERSIONS: ReadonlyArray<ObjectModelVersionInfo> = ${JSON.stringify(
			VERSIONS_IN_WINDOW.map((v) => ({ version: v, hasData: !NO_OM_SOURCE_AVAILABLE.has(v) })),
			null,
			"\t",
		)};

/** The newest RRF release this schema has object-model data for. */
export const OBJECT_MODEL_BASELINE = "${TRACKED_VERSIONS[TRACKED_VERSIONS.length - 1]}";
`;
		writeFileSync(join(OUT_DIR, "versions.ts"), versionsHeader);

		const schemaHeader = `/**
 * Object-model path existence/deprecation per RRF release (task 11, docs/tasks/11-object-model-schema.md).
 * GENERATED by scripts/build-om-schema.mjs - do not hand-edit; edit the generator and re-run it.
 * "since" omitted = present at the oldest tracked version ("${TRACKED_VERSIONS[0]}"); "until" omitted
 * = still present at the newest ("${TRACKED_VERSIONS[TRACKED_VERSIONS.length - 1]}").
 */

import { OBJECT_MODEL_VERSIONS } from "./versions.js";

export interface ObjectModelPathEntry {
	path: string;
	since?: string;
	until?: string;
	/** source is set when the RRF source (not the mirror) decides the date - see RRF_OBSOLETE_FROM in scripts/build-om-schema.mjs. */
	deprecated?: { since: string; message: string; source?: string };
	/** How many times this path's own value can be indexed: 1 for an array, collection or dictionary
	 *  (\`heat.heaters\`, \`sensors.probes[].offsets\`), 2 for an array of arrays; omitted for anything that
	 *  isn't indexable. \`objectModelPath\` accepts \`<path>[]\` (and \`<path>[][]\`) up to this depth. */
	array?: number;
	/** Set only for a path RRF serves but the \`@duet3d/objectmodel\` package (documentation.json and the
	 *  TypeScript source alike) doesn't declare - the RRF source this was read from. */
	source?: string;
	/** Set on a path that stopped existing because RRF moved the data: where it went, in words a user
	 *  reading a "removed" finding can act on. */
	note?: string;
}

/** Every known path with its lifetime, exported so other generators (task 12's release-events store)
 *  can turn "path added/removed/deprecated at version X" straight into a ChangeEvent without
 *  re-deriving this data. */
export const OBJECT_MODEL_PATHS: ReadonlyArray<ObjectModelPathEntry> = ${JSON.stringify(
			paths.map(entryFor),
			null,
			"\t",
		)};
const PATHS = OBJECT_MODEL_PATHS;

const BY_PATH: ReadonlyMap<string, ObjectModelPathEntry> = new Map(PATHS.map((e) => [e.path, e]));
const TRACKED_ORDER: ReadonlyArray<string> = ${JSON.stringify(TRACKED_VERSIONS)};

/** The entry \`path\` refers to. A path that is itself a listed entry is that entry; one that is a listed
 *  entry plus trailing \`[]\` groups - an element of an array (\`heat.heaters[]\`, \`sensors.probes[].offsets[]\`,
 *  \`heat.bedHeaterMapping[][]\`) - refers to the array's own entry, as long as the array can be indexed
 *  that many times. Neither documentation.json nor RRF's tables list \`X[]\` separately from \`X\`. */
function entryFor(path: string): ObjectModelPathEntry | undefined {
	const direct = BY_PATH.get(path);
	if (direct !== undefined) return direct;
	let base = path;
	let depth = 0;
	while (base.endsWith("[]")) {
		base = base.slice(0, -2);
		depth++;
	}
	if (depth === 0) return undefined;
	const owner = BY_PATH.get(base);
	return owner !== undefined && (owner.array ?? 0) >= depth ? owner : undefined;
}

function trackedIndex(version: string): number {
	const i = TRACKED_ORDER.indexOf(version);
	if (i === -1) {
		const known = OBJECT_MODEL_VERSIONS.find((v) => v.version === version);
		throw new Error(
			known === undefined
				? \`"\${version}" is not one of OBJECT_MODEL_VERSIONS\`
				: \`"\${version}" has no object-model data (OBJECT_MODEL_VERSIONS reports hasData: false)\`,
		);
	}
	return i;
}

export interface ObjectModelPathStatus {
	known: boolean;
	deprecated?: string;
	since?: string;
	until?: string;
}

/** Whether \`path\` (already normalised - \`[]\` for every array/dictionary index, as task 07's
 *  expression-path handling already produces; a trailing \`[]\` on an indexable path is accepted, see
 *  \`entryFor\`) is part of the object model at \`rrfVersion\`, and
 *  whether/since-when it's deprecated. Throws if \`rrfVersion\` isn't one of OBJECT_MODEL_VERSIONS or
 *  has no tracked data (see ObjectModelVersionInfo.hasData). */
export function objectModelPath(path: string, rrfVersion: string): ObjectModelPathStatus {
	const versionIndex = trackedIndex(rrfVersion);
	const entry = entryFor(path);
	if (entry === undefined) return { known: false };
	const sinceIndex = entry.since === undefined ? 0 : trackedIndex(entry.since);
	const untilIndex = entry.until === undefined ? TRACKED_ORDER.length - 1 : trackedIndex(entry.until);
	const known = versionIndex >= sinceIndex && versionIndex <= untilIndex;
	if (!known) return { known: false };
	const result: ObjectModelPathStatus = { known: true };
	if (entry.since !== undefined) result.since = entry.since;
	if (entry.until !== undefined) result.until = entry.until;
	if (entry.deprecated !== undefined && trackedIndex(entry.deprecated.since) <= versionIndex) {
		result.deprecated = entry.deprecated.message;
	}
	return result;
}

export interface ObjectModelChange {
	path: string;
	change: "added" | "removed" | "deprecated";
	version: string;
}

/** Every object-model path change between two tracked versions, in the direction actually given -
 *  a downgrade (\`toVersion\` older than \`fromVersion\`) reports each addition going forward as a
 *  "removed" and each removal going forward as an "added", so the result always describes what
 *  changes moving from \`fromVersion\` to \`toVersion\`, whichever way that runs. */
export function objectModelChanges(fromVersion: string, toVersion: string): ReadonlyArray<ObjectModelChange> {
	const fromIndex = trackedIndex(fromVersion);
	const toIndex = trackedIndex(toVersion);
	const forward = toIndex >= fromIndex;
	const [lo, hi] = forward ? [fromIndex, toIndex] : [toIndex, fromIndex];
	const changes: Array<ObjectModelChange> = [];
	for (const entry of PATHS) {
		const sinceIndex = entry.since === undefined ? 0 : trackedIndex(entry.since);
		const untilIndex = entry.until === undefined ? TRACKED_ORDER.length - 1 : trackedIndex(entry.until);
		const presentAtLo = sinceIndex <= lo && lo <= untilIndex;
		const presentAtHi = sinceIndex <= hi && hi <= untilIndex;
		// The reported "version" is always the actual RRF version the underlying transition happened
		// at: entry.since for an addition, and for a removal the first tracked version AFTER entry.until (which is
		// the LAST version the path is present in - reporting it would date the removal to a version the path
		// still exists in, outside the (from, to] window of the very query that found it) -
		// direction only flips which LABEL ("added" vs "removed") that same transition gets, not
		// where it's pinned. Pinning it to a range endpoint instead (an earlier version of this
		// function did exactly that) reports the wrong version for every downgrade comparison whose
		// range doesn't start/end exactly on the transition itself.
		if (!presentAtLo && presentAtHi) {
			changes.push({ path: entry.path, change: forward ? "added" : "removed", version: entry.since ?? TRACKED_ORDER[lo] });
		} else if (presentAtLo && !presentAtHi) {
			changes.push({ path: entry.path, change: forward ? "removed" : "added", version: TRACKED_ORDER[untilIndex + 1] ?? TRACKED_ORDER[hi] });
		}
		if (entry.deprecated !== undefined) {
			const depIndex = trackedIndex(entry.deprecated.since);
			if (depIndex > lo && depIndex <= hi) {
				changes.push({ path: entry.path, change: "deprecated", version: entry.deprecated.since });
			}
		}
	}
	return changes.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}
`;
		writeFileSync(join(OUT_DIR, "schema.ts"), schemaHeader);
		console.log(`Wrote ${join(OUT_DIR, "versions.ts")} and ${join(OUT_DIR, "schema.ts")}: ${paths.length} paths across ${TRACKED_VERSIONS.length} tracked versions.`);
	} finally {
		rmSync(workDir, { recursive: true, force: true });
	}
}

function fetchObjectModelTag(tag, workDir) {
	// `tar` on this platform (Git-Bash's bsdtar under the Bash tool) reads a `C:\...`-shaped argument
	// as a `host:path` remote-tar spec, not a Windows path - passing a bare relative filename with
	// `cwd` set avoids that entirely, the same fix `--bootstrap`'s own `tar xzf` in
	// `build-dictionary.mjs` didn't need only because it never took an absolute Windows path.
	const tgzName = `${tag}.tar.gz`;
	const buf = execFileSync("gh", ["api", `repos/Duet3D/ObjectModel/tarball/${tag}`], { maxBuffer: 1024 * 1024 * 64 });
	writeFileSync(join(workDir, tgzName), buf);
	execFileSync("tar", ["xzf", tgzName], { cwd: workDir });
	const extracted = readdirSync(workDir).find((n) => n.startsWith("Duet3D-ObjectModel-"));
	if (extracted === undefined) throw new Error(`tarball for ${tag} didn't extract a Duet3D-ObjectModel-* directory`);
	return join(workDir, extracted, "src");
}

async function validate() {
	const workDir = mkdtempSync(join(tmpdir(), "dwc-gcode-core-om-validate-"));
	try {
		console.log("Fetching Duet3D/ObjectModel @ v3.7.0-rc.1 ...");
		const srcDir = fetchObjectModelTag("v3.7.0-rc.1", workDir);
		const derived = derivePathsFromSource(srcDir).paths;

		console.log("Fetching @duet3d/objectmodel@3.7.0-rc.1's real documentation.json ...");
		execFileSync("npm", ["pack", "@duet3d/objectmodel@3.7.0-rc.1", "--silent"], { cwd: workDir, stdio: "inherit", shell: true });
		const tarball = readdirSync(workDir).find((f) => f.endsWith(".tgz"));
		execFileSync("tar", ["xzf", tarball], { cwd: workDir });
		const real = new Set(Object.keys(JSON.parse(readFileSync(join(workDir, "package", "dist", "documentation.json"), "utf-8"))));

		const missingFromDerived = [...real].filter((p) => !derived.has(p)).sort();
		const extraInDerived = [...derived].filter((p) => !real.has(p)).sort();
		const unexplainedMissing = missingFromDerived.filter((p) => !(p in KNOWN_DERIVATION_GAPS));
		const unexplainedExtra = extraInDerived.filter((p) => !(p in KNOWN_DERIVATION_GAPS));

		console.log(`Real documentation.json: ${real.size} paths. Derived: ${derived.size} paths.`);
		console.log(`In real but not derived (${missingFromDerived.length}, ${unexplainedMissing.length} unexplained):`);
		for (const p of missingFromDerived) console.log(`  ${p}${p in KNOWN_DERIVATION_GAPS ? `  (${KNOWN_DERIVATION_GAPS[p]})` : ""}`);
		console.log(`In derived but not real (${extraInDerived.length}, ${unexplainedExtra.length} unexplained):`);
		for (const p of extraInDerived) console.log(`  ${p}${p in KNOWN_DERIVATION_GAPS ? `  (${KNOWN_DERIVATION_GAPS[p]})` : ""}`);

		if (unexplainedMissing.length > 0 || unexplainedExtra.length > 0) {
			console.error("\nUnexplained differences - fix the parser or add a reasoned KNOWN_DERIVATION_GAPS entry.");
			process.exitCode = 1;
		} else {
			console.log("\nAll differences are accounted for in KNOWN_DERIVATION_GAPS.");
		}
	} finally {
		rmSync(workDir, { recursive: true, force: true });
	}
}

const args = process.argv.slice(2);
if (args.includes("--validate")) {
	await validate();
} else {
	await build();
}
