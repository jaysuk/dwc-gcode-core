import { describe, expect, it } from "vitest";

import { COMMANDS } from "../src/dictionary/commands.js";
import { diagnoseDocument } from "../src/diagnostics/diagnose.js";
import { parseDocument } from "../src/document.js";
import { loadProject } from "../src/project.js";
import { reachesMacroFile } from "../src/files/customCodes.js";
import { objectModelPath } from "../src/objectmodel/schema.js";
import { changesBetween } from "../src/releases/changes.js";
import { severityOf } from "../src/releases/actions.js";
import { impactOf } from "../src/releases/impact.js";
import { isTrackedRelease, RELEASES } from "../src/releases/releases.js";

// What changed for a user's files between RRF 3.7.0 and 3.7.1-rc.1. 3.7.1-rc.1 is tracked as a PROVISIONAL build (no tag existed when it was read, 2026-11-28),
// so RRF_BASELINE stays 3.7.0; docs/rrf-triage/3.7.0..3.7.1-rc.1.md says what was read and what is still owed when the tag lands.

const STABLE = "3.7.0";
const RC1 = "3.7.1-rc.1";

const ids = (text: string, from = STABLE, to = RC1): Array<string> => impactOf(parseDocument(text), from, to).map((f) => f.event.id);

describe("3.7.1-rc.1 is a tracked, provisional release", () => {
	it("follows 3.7.0 with the 3.7.0+1 build, and is a build rather than a tag", () => {
		expect(RELEASES.slice(-3).map((r) => r.version)).toEqual([STABLE, "3.7.0+1", RC1]);
		expect(RELEASES.at(-1)?.kind).toBe("build");
		for (const v of [RC1, "3.7.1-rc.1(CAN0)", "3.7.0+1"]) expect(isTrackedRelease(v), v).toBe(true);
	});

	it("holds exactly the hand-written events this pass added", () => {
		const hand = changesBetween(STABLE, RC1).map((e) => e.id).filter((id) => !id.startsWith("om-") && !id.startsWith("dict-"));
		expect(hand.sort()).toEqual([
			"g30-aborts-when-probe-not-triggered", "m25-1-feed-hold-replaces-custom-macro", "m571-retraction-output", "m571-retraction-pwm",
			"m675-rotational-axis-conversion", "m917-honoured-in-phase-stepping",
		]);
	});
});

describe("feed hold: M25.1, M24 and M581 K", () => {
	it("M25.1 is a command from 3.7.1-rc.1, and a line using it is flagged both ways", () => {
		expect(COMMANDS["M25.1"]?.since).toBe(RC1);
		expect(COMMANDS["M25.1"]?.parameters.map((p) => p.letter)).toEqual(["S"]);
		expect(ids("M25.1\n")).toContain("m25-1-feed-hold-replaces-custom-macro");
		expect(ids("M25.1\n", RC1, STABLE)).toEqual(expect.arrayContaining(["m25-1-feed-hold-replaces-custom-macro", "dict-M25.1-added"]));
		expect(ids("M25\n")).not.toContain("m25-1-feed-hold-replaces-custom-macro");
		expect(severityOf({ ...changesBetween(STABLE, RC1).find((e) => e.id === "m25-1-feed-hold-replaces-custom-macro")!, direction: "upgrade" })).toBe("differs");
	});

	it("a /sys/M25.1.g is no longer reached from 3.7.1-rc.1, and still is on 3.7.0: M25 keeps its fraction for the dispatcher only from there", () => {
		expect(reachesMacroFile("M25.1")).toBe(false); // no version = the newest tracked release
		expect(reachesMacroFile("M25.2", RC1)).toBe(false);
		expect(reachesMacroFile("M25.1", STABLE)).toBe(true);
		expect(reachesMacroFile("M25.1", "3.6.3")).toBe(true);
		expect(reachesMacroFile("M26.1", RC1)).toBe(true); // an M-code that takes no fraction still goes to TryMacroFile
	});

	it("the project call graph follows the target firmware: M25.1 calls /sys/M25.1.g on 3.7.0 only", () => {
		const files = [{ path: "0:/sys/config.g", text: "M25.1\n" }, { path: "0:/sys/M25.1.g", text: "; x\n" }];
		expect(loadProject(files, { firmwareVersion: STABLE }).calls.map((c) => c.to)).toEqual(["sys/m25.1.g"]);
		expect(loadProject(files, { firmwareVersion: RC1 }).calls).toEqual([]);
	});

	it("M581 takes K from 3.7.1-rc.1 (0-4), and moving back flags a line that gives it", () => {
		const k = COMMANDS["M581"]?.parameters.find((p) => p.letter === "K");
		expect(k).toMatchObject({ since: RC1, range: { min: 0, max: 4 } });
		expect(ids("M581 T2 P1 S1 K3\n", RC1, STABLE)).toContain("dict-M581-K-added");
		// going up it is an `added`: listed, but nothing to change (info)
		const up = impactOf(parseDocument("M581 T2 P1 S1 K3\n"), STABLE, RC1).filter((f) => f.event.id === "dict-M581-K-added");
		expect(up.map((f) => f.direction)).toEqual(["upgrade"]);
		expect(severityOf({ ...up[0]!.event, direction: up[0]!.direction })).toBe("info");
		expect(ids("M581 T2 P1 S1\n", RC1, STABLE)).not.toContain("dict-M581-K-added");
	});
});

describe("M571 retraction output", () => {
	it("a two-element P or S is new in 3.7.1-rc.1; one element is as before", () => {
		expect(ids("M571 P1:2 S0.5:1\n", RC1, STABLE)).toEqual(expect.arrayContaining(["m571-retraction-output", "m571-retraction-pwm"]));
		expect(ids("M571 P1 S0.5\n", RC1, STABLE)).not.toEqual(expect.arrayContaining(["m571-retraction-output"]));
		expect(ids("M571 P1 S0.5\n", RC1, STABLE)).not.toContain("m571-retraction-pwm");
	});

	it("the dictionary lists P and S as one or two elements", () => {
		for (const letter of ["P", "S"]) {
			expect(COMMANDS["M571"]?.parameters.find((p) => p.letter === letter), letter).toMatchObject({ list: true, listLength: [1, 2] });
		}
	});
});

describe("object model: 3.7.1-rc.1", () => {
	it("serves the driver state, the CAN interface and the bootloader version, and no longer boards[].maxHeaters", () => {
		for (const path of ["move.axes[].state", "move.extruders[].state", "boards[].interface", "boards[].bootloaderVersion"]) {
			expect(objectModelPath(path, STABLE).known, `${path} at 3.7.0`).toBe(false);
			expect(objectModelPath(path, RC1).known, `${path} at rc.1`).toBe(true);
		}
		expect(objectModelPath("boards[].maxHeaters", STABLE).known).toBe(true);
		expect(objectModelPath("boards[].maxHeaters", RC1).known).toBe(false);
	});
});

describe("M912 P", () => {
	// The handler never reads P ("Currently we ignore the P parameter (i.e. temperature measurement channel)"), but `M912 P0 S-2.5` is the way
	// the wiki writes it, so the linter must not call it unknown.
	it("is a known parameter, so the usual spelling is not flagged", () => {
		const diags = diagnoseDocument(parseDocument("M912 P0 S-2.5\n"), "config.g", { firmwareVersion: STABLE }).filter((d) => d.rule === "dictionary/unknown-parameter");
		expect(diags).toHaveLength(0);
		expect(diagnoseDocument(parseDocument("M912 Q1\n"), "config.g", { firmwareVersion: STABLE }).filter((d) => d.rule === "dictionary/unknown-parameter")).toHaveLength(1);
	});
});
