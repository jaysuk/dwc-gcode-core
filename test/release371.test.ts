import { describe, expect, it } from "vitest";
import { parseDocument } from "../src/document.js";
import { impactOf } from "../src/releases/impact.js";

/** The `id`s found in `text` when moving between two RRF versions, one entry per finding. */
const ids = (text: string, from = "3.7.0", to = "3.7.1") => impactOf(parseDocument(text), from, to).map((f) => f.event.id);

describe("3.7.1: an object-model array of objects or arrays can no longer go into a variable", () => {
	const ID = "expr-object-array-to-variable";

	it.each([
		"var a = move.axes",
		"global t = tools",
		"set global.h = {heat.heaters}",
		"set var.m = move.kinematics.forwardMatrix",
	])("flags %s", (line) => {
		expect(ids(line)).toContain(ID);
		expect(ids(line, "3.7.1-rc.1")).toContain(ID);
	});

	it.each([
		"var n = #move.axes",
		"var h = move.axes[0].homed",
		"var d = move.axes[0].drivers",
		"var s = global.saved",
		"echo move.axes",
		"if #tools > 1",
	])("leaves %s alone", (line) => {
		expect(ids(line)).not.toContain(ID);
	});
});

describe("3.7.1: move.motionSystems[].userPosition reports a different number", () => {
	const ID = "om-motion-systems-user-position-value";

	it("flags the array and one of its elements", () => {
		expect(ids("echo move.motionSystems[0].userPosition")).toContain(ID);
		expect(ids("G1 X{move.motionSystems[0].userPosition[0]}")).toContain(ID);
	});

	it("does not flag move.axes[].userPosition, which did not change", () => {
		expect(ids("echo move.axes[0].userPosition")).not.toContain(ID);
	});

	it("says nothing between 3.7.0 and 3.7.1-rc.1", () => {
		expect(ids("echo move.motionSystems[0].userPosition[0]", "3.7.0", "3.7.1-rc.1")).not.toContain(ID);
	});
});
