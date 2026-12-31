import { describe, expect, it } from "vitest";

import { parseDocument } from "../src/document.js";
import { diagnoseDocument, diagnoseProject } from "../src/diagnostics/diagnose.js";
import { loadProject, type ProjectFile } from "../src/project.js";
import { RRF_BASELINE } from "../src/rrf.js";
import { forgetConditions, traceVariables, UNKNOWN_GLOBALS, type GlobalsState } from "../src/variables.js";

const T = "\t";
const src = (...lines: Array<string>): string => lines.join("\n") + "\n";
/** `role name status` for each site, e.g. `use global.a defined`; `-` for a line that never runs. */
const trace = (...lines: Array<string>): Array<string> => traceVariables(parseDocument(src(...lines))).sites
	.map((s) => `${s.line + 1} ${s.role} ${s.scope}.${s.name} ${s.reachable ? s.status : "-"}`);
const last = (...lines: Array<string>): string => trace(...lines).pop()!.split(" ").pop()!;
const problems = (files: Record<string, string>): Array<string> => diagnoseProject(
	loadProject(Object.entries(files).map(([path, text]): ProjectFile => ({ path: `0:/${path}`, text }))), { firmwareVersion: RRF_BASELINE },
).map((d) => `${d.rule} ${d.file.slice(3)}:${d.line + 1}`);
const macro = (...lines: Array<string>): Array<string> => problems({ "sys/config.g": "G90\n", "macros/m.g": src(...lines) });

describe("exists() guards", () => {
	it.each([
		["the test itself and the block it guards", ["if exists(global.a)", T + "echo global.a"]],
		["the length form", ["if exists(#global.a)", T + "echo #global.a"]],
		["an element", ["if exists(global.a[2])", T + "echo global.a[2]"]],
		["the rest of an &&", ["if exists(global.a) && global.a > 1", T + "G90"]],
		["the rest of a !exists ||", ["if !exists(global.a) || global.a > 1", T + "G90"]],
		["else of !exists", ["if !exists(global.a)", T + "echo 1", "else", T + "echo global.a"]],
		["elif after !exists", ["if !exists(global.a)", T + "echo 1", "elif global.a > 2", T + "echo global.a"]],
		["M99 when missing", ["if !exists(global.a)", T + "M99", "echo global.a"]],
		["abort when missing", ["if !exists(global.a)", T + "abort \"no\"", "echo global.a"]],
		["two at once, then M99", ["if !exists(global.a) || !exists(global.b)", T + "M99", "echo global.a + global.b"]],
		["created when missing", ["if !exists(global.a)", T + "global a = 1", "echo global.a", "set global.a = 2"]],
		["comparison with true/false", ["if exists(global.a) == false", T + "M99", "echo global.a"]],
		["a ternary", ["echo exists(global.a) ? global.a : 0"]],
		["a result kept in a var", ["var ok = exists(global.a) && global.a > 1", "if var.ok", T + "echo global.a"]],
		["a braced parameter", ["G1 X{exists(global.a) ? global.a : 0}"]],
		["while", ["while exists(global.a) && iterations < global.a", T + "echo global.a"]],
		["continue when missing", ["while iterations < 3", T + "if !exists(global.a)", T + T + "continue", T + "echo global.a"]],
		["break when missing", ["while iterations < 3", T + "if !exists(global.a)", T + T + "break", T + "echo global.a"]],
	])("nothing to report: %s", (_name, lines) => expect(macro(...lines)).toEqual([]));

	it.each([
		["the wrong global is checked", ["if exists(global.b)", T + "echo global.a"], "macros/m.g:2"],
		["after the guarded block", ["if exists(global.a)", T + "echo 1", "echo global.a"], "macros/m.g:3"],
		["|| does not guard", ["if exists(global.a) || global.a > 1", T + "G90"], "macros/m.g:1"],
		["one of two alternatives", ["if exists(global.a) || exists(global.b)", T + "echo global.a"], "macros/m.g:2"],
		["the index inside exists() is really read", ["if exists(global.b[global.a])", T + "G90"], "macros/m.g:1"],
		["set, with an element", ["set global.a[0] = 1"], "macros/m.g:1"],
		["set, value and index", ["if exists(global.b)", T + "set global.b[global.a] = 1"], "macros/m.g:2"],
	])("still reported: %s", (_name, lines, where) => {
		const found = macro(...lines);
		expect(found.length).toBe(1);
		expect(found[0]).toMatch(new RegExp(`^(project/undefined-symbol|structure/missing-global) ${where}$`));
	});

	it("reports a use where exists() said it is missing, even if another file creates it", () => {
		const files = { "sys/config.g": "global a = 1\n", "macros/m.g": src("if !exists(global.a)", T + "echo global.a") };
		expect(problems(files)).toEqual(["structure/missing-global macros/m.g:2"]);
		// ... unless a macro in between may have created it
		expect(problems({ ...files, "macros/m.g": src("if !exists(global.a)", T + "M98 P\"config.g\"", T + "echo global.a") })).toEqual([]);
	});
	it("reports a missing global once, not under both rules", () => {
		expect(macro("if !exists(global.a)", T + "echo global.a")).toEqual(["structure/missing-global macros/m.g:2"]);
	});
	it("a failed exists() on an element doesn't mean the global is missing", () => {
		expect(last("if !exists(global.a[3])", T + "echo global.a")).toBe("unknown");
	});
	it("a kept result that has gone stale is not used to say something is missing", () => {
		expect(last("var ok = exists(global.a)", "if !var.ok", T + "echo global.a")).toBe("unknown");
		expect(last("var ok = exists(global.a)", "set var.ok = true", "if var.ok", T + "echo global.a")).toBe("unknown");
		expect(trace("var a = true", "set var.a = var.a && exists(global.b)", "if var.a", T + "echo global.b").pop()).toContain("global.b defined");
	});
	it("sites carry exact spans", () => {
		const text = src("N10 set global.abc[var.i] = global.d ; global.no");
		const { sites } = traceVariables(parseDocument(text));
		expect(sites.map((s) => [s.role, text.slice(s.start, s.end)])).toEqual([["set", "abc"], ["use", "var.i"], ["use", "global.d"]]);
	});
});

describe("var scope", () => {
	it.each([
		["declared, then used in deeper blocks", ["var x = 1", "if true", T + "while var.x < 3", T + T + "set var.x = var.x + 1", "echo var.x"]],
		["declared afresh each round", ["while iterations < 3", T + "var x = 1", T + "echo var.x"]],
		["same name in two blocks", ["if exists(param.A)", T + "var x = 1", "else", T + "var x = 2"]],
		["same name after the block ended", ["if exists(param.A)", T + "var x = 1", "var x = 2"]],
		["guarded", ["if exists(var.x)", T + "echo var.x"]],
		["an array element", ["var x = {1,2}", "set var.x[0] = 5"]],
		["declared above an M98", ["var x = 1", "M98 P\"config.g\" A{var.x}", "echo var.x"]],
	])("nothing to report: %s", (_name, lines) => expect(macro(...lines)).toEqual([]));

	it.each([
		["never declared", ["echo var.x"], "undeclared-variable macros/m.g:1", /isn't declared in this file$/],
		["set, never declared", ["set var.x = 1"], "undeclared-variable macros/m.g:1", /isn't declared/],
		["the block ended", ["if exists(param.A)", T + "var x = 1", "echo var.x"], "undeclared-variable macros/m.g:3", /line 2 ended/],
		["indentation alone makes a block", [T + "var x = 1", "echo var.x"], "undeclared-variable macros/m.g:2", /line 1 ended/],
		["used too early", ["echo var.x", "var x = 1"], "undeclared-variable macros/m.g:1", /before it is declared on line 2/],
		["last round's", ["while iterations < 3", T + "if iterations > 0", T + T + "echo var.x", T + "var x = 1"], "undeclared-variable macros/m.g:3", /before/],
		["declared twice", ["var x = 1", "var x = 2"], "variable-already-declared macros/m.g:2", /set var\.x/],
		["declared again in a deeper block", ["var x = 1", "if true", T + "var x = 2"], "variable-already-declared macros/m.g:3", /set var\.x/],
		["wrong case", ["var soakTime = 1", "echo var.soaktime"], "undeclared-variable macros/m.g:2", /isn't declared/],
	])("reported: %s", (_name, lines, what, message) => {
		expect(macro(...lines)).toEqual([`structure/${what}`]);
		expect(diagnoseDocument(parseDocument(src(...lines)), "m.g", { firmwareVersion: RRF_BASELINE })[0].message).toMatch(message);
	});

	it("says when the calling file has the variable", () => {
		const project = loadProject([
			{ path: "0:/macros/a.g", text: "var x = 1\nM98 P\"0:/macros/B.g\"\n" },
			{ path: "0:/macros/b.g", text: "echo var.x\n" },
		]);
		const [d, ...rest] = diagnoseProject(project, { firmwareVersion: RRF_BASELINE });
		expect(rest).toEqual([]);
		expect(d).toMatchObject({ rule: "structure/undeclared-variable", file: "0:/macros/b.g" });
		expect(d.message).toContain("0:/macros/a.g declares one");
	});
	it("lines that never run are left alone", () => {
		expect(macro("M99", "echo var.x")).toEqual([]);
		expect(macro("while true", T + "G4 S1", "echo var.x")).toEqual([]);
		expect(macro("while true", T + "if exists(param.A)", T + T + "break", "echo var.x")).toEqual(["structure/undeclared-variable macros/m.g:4"]);
	});
});

describe("creating a global twice", () => {
	it("in one file is an error, reported once", () => {
		expect(problems({ "sys/config.g": "global a = 1\nglobal a = 2\n" })).toEqual(["structure/variable-already-declared sys/config.g:2"]);
		expect(macro("if exists(global.a)", T + "global a = 1")).toEqual(["structure/variable-already-declared macros/m.g:2"]);
	});
	it("in two files is still a duplicate, unless the second checks first", () => {
		expect(problems({ "sys/config.g": "global a = 1\n", "sys/z.g": "global a = 1\n" })).toEqual(["project/duplicate-definition sys/z.g:1"]);
		expect(problems({ "sys/config.g": "global a = 1\n", "sys/z.g": src("if exists(global.a)", T + "M99", "global a = 1") })).toEqual([]);
	});
});

describe("following calls", () => {
	const missing: GlobalsState = { known: new Map(), others: "undefined" };
	it("uses the globals given, and what afterCommands says about them", () => {
		const doc = parseDocument(src("echo global.a", "M98 P\"x.g\"", "echo global.a"));
		const run = (after: (g: GlobalsState) => GlobalsState | null) => {
			const r = traceVariables(doc, { globals: missing, afterCommands: (line, g) => { expect(line).toBe(1); return after(g); } });
			return [...r.sites.map((s) => (s.reachable ? s.status : "-")), r.exit === null ? null : r.exit.known.get("a") ?? r.exit.others];
		};
		expect(run((g) => g)).toEqual(["undefined", "undefined", "undefined"]);
		expect(run((g) => ({ ...g, known: new Map([["a", "defined"]]) }))).toEqual(["undefined", "defined", "defined"]);
		expect(run(() => null)).toEqual(["undefined", "-", null]);
	});
	it("joins the ways out: M99 and the end of the file, not abort", () => {
		const exit = (...lines: Array<string>) => traceVariables(parseDocument(src(...lines)), { globals: missing }).exit?.known.get("a");
		expect(exit("if state.upTime > 1", T + "global a = 1", T + "M99", "global a = 2")).toBe("defined");
		expect(exit("if state.upTime > 1", T + "global a = 1", T + "M99")).toBe("maybe");
		expect(exit("if state.upTime > 1", T + "abort", "global a = 2")).toBe("defined");
		expect(traceVariables(parseDocument("abort\nglobal a = 1\n")).exit).toBeNull();
	});
	it("takes the caller's word for a condition", () => {
		const doc = parseDocument(src("if state.upTime > 1 && fileexists(\"/sys/x.g\")", T + "M99", "if !fileexists(\"/sys/x.g\")", T + "M99", "global a = 1"));
		const exit = (answer: boolean | null) => traceVariables(doc, { globals: missing, knownCondition: (n) => (n.type === "call" && n.name === "fileexists" ? answer : null) }).exit?.known.get("a");
		expect([exit(null), exit(true), exit(false)]).toEqual(["maybe", "maybe", undefined]);
	});
	it("marks only the last time through a loop as final, and lists each site once", () => {
		const finals: Array<boolean> = [];
		const doc = parseDocument(src("while iterations < 2", T + "while iterations < 2", T + T + "G4 P{global.a}"));
		const { sites } = traceVariables(doc, { globals: UNKNOWN_GLOBALS, afterCommands: (_l, g, final) => { finals.push(final); return g; } });
		expect(sites.length).toBe(1);
		expect(finals.filter(Boolean).length).toBe(1);
		expect(finals.length).toBeGreaterThan(1);
	});
});

/**
 * Random macros, run by a small interpreter that takes every "don't know" condition at random. Whatever a run
 * does, a site said to be "defined" must find its variable, "undefined" must not, and an unreachable one must
 * never run. The interpreter shares no code with the tracer.
 */
describe("agrees with running the file", () => {
	type Cond = { text: string; test: (has: (n: string) => boolean, coin: () => boolean) => boolean };
	type Node = { kind: "line"; text: string; act: "use" | "declare" | "M99" | "abort" | "break" | "continue"; name: string; line: number }
		| { kind: "if"; arms: Array<{ cond: Cond | null; body: Array<Node>; line: number }> } | { kind: "while"; cond: Cond; body: Array<Node>; line: number };

	function build(seed: number): { root: Array<Node>; text: string } {
		let x = seed * 2654435761 >>> 0 || 1;
		const rnd = (n: number): number => { x ^= x << 13; x >>>= 0; x ^= x >>> 17; x ^= x << 5; x >>>= 0; return x % n; };
		const names = ["global.a", "global.b", "var.c", "var.d"];
		const lines: Array<string> = [];
		const cond = (depth = 0): Cond => {
			const k = rnd(depth > 2 ? 3 : 7);
			const n = names[rnd(4)];
			if (k < 2) return { text: `exists(${n})`, test: (has) => has(n) };
			if (k === 2) return { text: "state.upTime > 5", test: (_h, coin) => coin() };
			if (k === 3) { const c = cond(depth + 1); return { text: `!(${c.text})`, test: (h, coin) => !c.test(h, coin) }; }
			const a = cond(depth + 1), b = cond(depth + 1);
			if (k === 4) return { text: `((${a.text}) && (${b.text}))`, test: (h, coin) => a.test(h, coin) && b.test(h, coin) };
			if (k === 5) return { text: `((${a.text}) || (${b.text}))`, test: (h, coin) => a.test(h, coin) || b.test(h, coin) };
			return { text: `((${a.text}) = false)`, test: (h, coin) => !a.test(h, coin) };
		};
		const body = (depth: number, inLoop: boolean): Array<Node> => Array.from({ length: 1 + rnd(4) }, (): Node => {
			const pad = T.repeat(depth);
			const k = rnd(depth > 3 ? 7 : 12);
			const line = lines.length;
			const put = (act: Extract<Node, { kind: "line" }>["act"], text: string, name = ""): Node => { lines.push(pad + text); return { kind: "line", text, act, name, line }; };
			const n = names[rnd(4)];
			if (k < 3) return put("use", `echo ${n}`, n);
			if (k < 6) return put("declare", `${n.replace(".", " ")} = 1`, n);
			if (k === 6) return rnd(3) > 0 ? put("use", `set ${n} = 2`, n) : inLoop && rnd(2) > 0 ? put(rnd(2) > 0 ? "break" : "continue", lines.length % 2 ? "break" : "break") : put(rnd(2) > 0 ? "M99" : "abort", "");
			if (k === 7) { const c = cond(); lines.push(`${pad}while ${c.text}`); return { kind: "while", cond: c, line, body: body(depth + 1, true) }; }
			const arms: Array<{ cond: Cond | null; body: Array<Node>; line: number }> = [];
			for (let i = 0; i < 1 + rnd(3); i++) { const c = cond(); arms.push({ cond: c, line: lines.push(`${pad}${i ? "elif" : "if"} ${c.text}`) - 1, body: body(depth + 1, inLoop) }); }
			if (rnd(2)) arms.push({ cond: null, line: lines.push(`${pad}else`) - 1, body: body(depth + 1, inLoop) });
			return { kind: "if", arms };
		});
		const root = body(0, false);
		const fix = (nodes: Array<Node>): void => { for (const n of nodes) {
			if (n.kind === "line") { if (["M99", "abort", "break", "continue"].includes(n.act)) lines[n.line] = /^\t*/.exec(lines[n.line])![0] + n.act; }
			else if (n.kind === "while") fix(n.body); else n.arms.forEach((a) => fix(a.body));
		} };
		fix(root);
		return { root, text: lines.join("\n") + "\n" };
	}

	it("for 3000 random files, 12 runs each", () => {
		let checked = 0, certain = 0;
		for (let seed = 1; seed <= 3000; seed++) {
			const { root, text } = build(seed);
			const sites = new Map(traceVariables(parseDocument(text)).sites.filter((s) => s.role !== "exists").map((s) => [s.line, s]));
			for (let run = 0; run < 12; run++) {
				let y = (seed * 31 + run * 7919 + 1) >>> 0;
				const coin = (): boolean => { y = (Math.imul(y, 1103515245) + 12345) >>> 0; return (y >>> 16) % 2 === 0; };
				const globals = new Set([coin() ? "global.a" : "", coin() ? "global.b" : ""]);
				const scopes: Array<Set<string>> = [new Set()];
				const has = (n: string): boolean => globals.has(n) || scopes.some((s) => s.has(n));
				let steps = 0;
				const exec = (nodes: Array<Node>): "" | "stop" | "break" | "continue" => {
					for (const n of nodes) {
						if (++steps > 200) return "stop";
						if (n.kind === "line") {
							if (n.act === "M99" || n.act === "abort") return "stop";
							if (n.act === "break" || n.act === "continue") return n.act;
							const site = sites.get(n.line)!;
							const there = has(n.name);
							checked++;
							if (site.status === "defined" || site.status === "undefined") certain++;
							if (!site.reachable || (site.status === "defined" && !there) || (site.status === "undefined" && there)) {
								throw new Error(`seed ${seed}, line ${n.line + 1}: said ${site.reachable ? site.status : "never runs"}, but it ${there ? "exists" : "is missing"}\n${text}`);
							}
							// Carry on past what RRF would stop at, as the tracer does.
							if (n.act === "declare") { if (n.name.startsWith("global")) globals.add(n.name); else if (!there) scopes[scopes.length - 1].add(n.name); }
							continue;
						}
						const inner = (body: Array<Node>) => { scopes.push(new Set()); const r = exec(body); scopes.pop(); return r; };
						if (n.kind === "if") {
							const arm = n.arms.find((a) => a.cond === null || a.cond.test(has, coin));
							const r = arm === undefined ? "" : inner(arm.body);
							if (r !== "") return r;
						} else {
							while (n.cond.test(has, coin)) {
								if (++steps > 200) return "stop";
								const r = inner(n.body);
								if (r === "stop") return r;
								if (r === "break") break;
							}
						}
					}
					return "";
				};
				exec(root);
			}
		}
		expect(checked).toBeGreaterThan(20_000);
		expect(certain / checked).toBeGreaterThan(0.5); // it does commit itself, rather than say "unknown" throughout
	}, 60_000);
});

describe("the same condition twice", () => {
	const missing: GlobalsState = { known: new Map(), others: "undefined" };
	/** The status of the last global mentioned, when none existed at the start. */
	const end = (...lines: Array<string>): string => traceVariables(parseDocument(src(...lines)), { globals: missing, afterCommands: (_l, g) => g }).sites.at(-1)!.status;
	const MON = "#sensors.filamentMonitors > 0";
	const create = (cond: string): Array<string> => [`if ${cond}`, T + "global a = 1"];
	const use = (cond: string): Array<string> => [`if ${cond}`, T + "echo global.a"];

	it.each<[string, Array<string>]>([
		["created if missing and the condition holds, used under the condition", [...create(`!exists(global.a) && ${MON}`), ...use(MON)]],
		["written the other way round", [...create(MON), ...use("0 < #sensors.filamentMonitors")]],
		["as != 0", [...create(MON), ...use("#sensors.filamentMonitors != 0")]],
		["as >= 1", [...create(MON), ...use("#sensors.filamentMonitors >= 1")]],
		["the else of the opposite", [...create(MON), "if #sensors.filamentMonitors = 0", T + "echo 1", "else", T + "echo global.a"]],
		["with more conditions", [...create(MON), ...use(`state.upTime > 5 && ${MON}`)]],
		["both of two", [...create(`${MON} && state.upTime > 5`), ...use(`state.upTime > 5 && ${MON}`)]],
		["both of two, and one more", [...create(`${MON} && state.upTime > 5`), ...use(`state.upTime > 5 && global.f && ${MON}`)]],
		["one of two, the same way", [...create(`${MON} || state.upTime > 5`), ...use(`state.upTime > 5 || ${MON}`)]],
		["one of two, used under the first", [...create(`${MON} || state.upTime > 5`), ...use(MON)]],
		["three, checked last", [...create(`${MON} && state.upTime > 5 && !exists(global.a)`), ...use(`${MON} && state.upTime > 5`)]],
		["either of two, both creating it", [...create(MON), "elif state.upTime > 5", T + "global a = 2", ...use("state.upTime > 5")]],
		["left early otherwise", [...create(MON), "if #sensors.filamentMonitors = 0", T + "M99", "echo global.a"]],
		["kept in a var", [`var has = ${MON}`, ...create("var.has"), ...use("var.has")]],
		["kept in a var, then written out", [`var has = ${MON}`, ...create("var.has"), ...use(MON)]],
		["a parameter, with a command between", [...create("exists(param.S)"), "M118 S\"x\"", ...use("exists(param.S)")]],
		["the rest of an &&", [...create(MON), `echo ${MON} && global.a > 1`]],
		["another global", ["global b = true", ...create("global.b"), ...use("global.b")]],
	])("the global is there: %s", (_name, lines) => expect(end(...lines)).toBe("unknown"));

	it.each<[string, Array<string>]>([
		["another condition", [...create(MON), ...use("state.upTime > 5")]],
		["the opposite", [...create(MON), ...use("#sensors.filamentMonitors = 0")]],
		["another number", [...create("#sensors.filamentMonitors > 1"), ...use(MON)]],
		["only one of two", [...create(`${MON} && state.upTime > 5`), ...use(MON)]],
		["one or the other", [...create(MON), ...use(`${MON} || state.upTime > 5`)]],
		["after the block", [...create(MON), `if ${MON}`, T + "echo 1", "echo global.a"]],
		["a var set in between", ["var has = state.upTime > 5", ...create("var.has"), "set var.has = true", ...use("var.has")]],
		["a global set in between", ["global b = state.upTime > 5", ...create("global.b"), "set global.b = true", ...use("global.b")]],
		["the round of a loop", ["while iterations < 3", T + "if iterations = 1", T + T + "global a = 1", T + "if iterations = 1", T + T + "echo global.a"]],
		["what a loop waited for", ["while state.upTime < 5", T + "if state.upTime = 2", T + T + "global a = 1", "echo global.a"]],
		["random()", [...create("random(2) > 0"), ...use("random(2) > 0")]],
	])("the global may be missing: %s", (_name, lines) => expect(end(...lines)).toBe("maybe"));

	it("goes with the globals to the next file, except what is about parameters or a global that is set", () => {
		const exit = (cond: string): GlobalsState => traceVariables(parseDocument(src(...create(cond))), { globals: missing }).exit!;
		const next = (globals: GlobalsState, cond: string): string => traceVariables(parseDocument(src(...use(cond))), { globals }).sites.at(-1)!.status;
		expect(next(exit(MON), MON)).toBe("unknown");
		expect(next(exit("exists(param.S)"), "exists(param.S)")).toBe("maybe");
		expect(next(exit("state.upTime > global.b"), "state.upTime > global.b")).toBe("unknown");
		expect(next(forgetConditions(exit("state.upTime > global.b"), ["c", "b"]), "state.upTime > global.b")).toBe("maybe");
		expect(next(forgetConditions(exit("state.upTime > global.bb"), ["b"]), "state.upTime > global.bb")).toBe("unknown");
	});
	it("tells the file it calls what holds at the call", () => {
		const seen: Array<string> = [];
		traceVariables(parseDocument(src(...create(MON), `if ${MON}`, T + "M98 P\"x.g\"", "M98 P\"x.g\"")), {
			globals: missing,
			afterCommands: (_l, globals) => { seen.push(traceVariables(parseDocument("echo global.a\n"), { globals }).sites[0].status); return globals; },
		});
		expect(seen).toEqual(["unknown", "maybe"]);
	});

	/** Random macros whose conditions keep their answer for a whole run. Run every way; "unknown" must mean it is there. */
	it("agrees with running 4000 random files", () => {
		type Env = { facts: Array<boolean>; globals: Map<string, boolean>; round: number };
		type Test = (e: Env) => boolean;
		type Step = (e: Env) => "" | "stop" | "break" | "continue";
		let protectedUses = 0, maybes = 0;
		for (let seed = 1; seed <= 4000; seed++) {
			let x = seed * 2654435761 >>> 0 || 1;
			const rnd = (n: number): number => { x ^= x << 13; x >>>= 0; x ^= x >>> 17; x ^= x << 5; x >>>= 0; return x % n; };
			const lines = [`global f = ${MON}`, "var v = state.upTime > 5"];
			const statuses = new Map<number, { status: string; reachable: boolean }>();
			let text = "";
			const cond = (depth = 0): { text: string; test: Test } => {
				const k = rnd(depth > 1 ? 7 : 10);
				if (k < 2) return [{ text: MON, test: (e: Env) => e.facts[0] }, { text: "#sensors.filamentMonitors = 0", test: (e: Env) => !e.facts[0] }][k];
				if (k === 2) return { text: "state.upTime > 5", test: (e) => e.facts[1] };
				if (k === 3) return { text: "5 >= state.upTime", test: (e) => !e.facts[1] };
				if (k === 4) return { text: "var.v", test: (e) => e.globals.get("v")! };
				if (k === 5) return { text: "global.f", test: (e) => e.globals.get("f")! };
				if (k === 6) return { text: "!exists(global.a)", test: (e) => !e.globals.has("a") };
				const a = cond(depth + 1), b = cond(depth + 1);
				if (k === 7) return { text: `!(${a.text})`, test: (e) => !a.test(e) };
				return k === 8 ? { text: `(${a.text} && ${b.text})`, test: (e) => a.test(e) && b.test(e) } : { text: `(${a.text} || ${b.text})`, test: (e) => a.test(e) || b.test(e) };
			};
			const block = (depth: number, loop: boolean): Step => {
				const pad = T.repeat(depth);
				const steps = Array.from({ length: depth === 0 ? 5 : 1 + rnd(2) }, (): Step => {
					const k = rnd(depth > 2 ? 7 : 12);
					const line = lines.length;
					if (k < 2) {
						lines.push(pad + "echo global.a");
						return (e) => {
							const { status, reachable } = statuses.get(line)!;
							const there = e.globals.has("a");
							if (!reachable || (there ? status === "undefined" : status === "defined" || status === "unknown")) throw new Error(`seed ${seed}, line ${line + 1}: said ${reachable ? status : "never runs"}, but it ${there ? "exists" : "is missing"}\n${text}`);
							return "";
						};
					}
					if (k < 5) { lines.push(pad + "global a = 1"); return (e) => { e.globals.set("a", true); return ""; }; }
					if (k === 5) {
						const c = cond(1), name = rnd(2) ? "f" : "v";
						lines.push(`${pad}set ${name === "f" ? "global" : "var"}.${name} = ${c.text}`);
						return (e) => { e.globals.set(name, c.test(e)); return ""; };
					}
					if (k === 6) {
						const act = loop ? (["M99", "break", "continue"] as const)[rnd(3)] : "M99";
						if (depth === 0) { lines.push("G90"); return () => ""; }
						lines.push(pad + act);
						return () => (act === "M99" ? "stop" : act);
					}
					if (k === 7) {
						lines.push(`${pad}while iterations < 2`);
						const body = block(depth + 1, true);
						return (e) => { for (let i = 0; i < 2; i++) { const r = body(e); if (r === "stop") return r; if (r === "break") break; } return ""; };
					}
					const arms = Array.from({ length: 1 + rnd(2) }, (_, i) => { const c = cond(); lines.push(`${pad}${i ? "elif" : "if"} ${c.text}`); return { test: c.test, body: block(depth + 1, loop) }; });
					if (rnd(2)) { lines.push(pad + "else"); arms.push({ test: () => true, body: block(depth + 1, loop) }); }
					return (e) => arms.find((a) => a.test(e))?.body(e) ?? "";
				});
				return (e) => { for (const step of steps) { const r = step(e); if (r !== "") return r; } return ""; };
			};
			const run = block(0, false);
			text = src(...lines);
			const { sites } = traceVariables(parseDocument(text), { globals: missing, afterCommands: (_l, g) => g });
			for (const s of sites) if (s.role === "use" && s.name === "a") {
				statuses.set(s.line, s);
				if (s.status === "unknown") protectedUses++;
				if (s.status === "maybe") maybes++;
			}
			for (let n = 0; n < 4; n++) {
				const facts = [n % 2 === 1, n > 1];
				run({ facts, globals: new Map([["f", facts[0]], ["v", facts[1]]]), round: 0 });
			}
		}
		expect(protectedUses).toBeGreaterThan(200);
		expect(maybes).toBeGreaterThan(200);
	}, 60_000);
});
