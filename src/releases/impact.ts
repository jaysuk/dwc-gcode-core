/**
 * Matches release change events against a real document (task 12, `docs/tasks/12-release-model.md`):
 * commands and parameters present (task 06's `GcodeDocument`), object-model paths and a couple of
 * expression-syntax features used in expressions (task 07's `ExprNode`).
 *
 * Coverage is intentionally partial, not a false claim of completeness:
 *  - `target.type === "command"` / `"parameter"`: exact, from the document's own lexed commands. A
 *    `whenAbsent` parameter target matches the command's own span on a line that does NOT give the letter
 *    (`"upgrade"`: only when the file is moving to the version that requires it). A `whenValue` parameter target
 *    matches only a parameter whose literal value is one of the listed ones (`M558 P3`); `whenCompanion` only on a command
 *    whose other letter has a listed literal value (`M669 K9`'s `D`); `whenElements` only on a literal list of that length.
 *  - `target.type === "objectModelPath"`: from `expressionsOfLine`'s already-extracted paths; reading an element of an
 *    array path (`...userPosition[0]`) is a read of that path.
 *  - `"object-array-to-variable"`: a `var`/`global`/`set` whose whole value is an object-model array with objects or arrays
 *    for items (the schema decides which those are).
 *  - `target.type === "syntax"`: otherwise only the features this module can actually recognise in an AST
 *    (`"array-literal"` - an `ExprNode` of type `"array"`; `"array-concat"` - a `^` binary operator unless
 *    one side provably can't be an array (`provablyNotArray`: a string/number literal, an arithmetic result, a `^` that is
 *    itself text...), since only array ^ array changed; when both sides might be arrays it still depends on runtime
 *    values this module can't know statically - the finding's own `message` says so; `"exists-argument-forms"` - an `exists(#x)` or `exists(x[0])` call). Any other `syntax` event's `feature` id is not detectable here and is
 *    silently skipped, not a false positive OR a false confidence of absence.
 *  - `target.type === "behaviour"`: only when the event names a `code` - matched at the same
 *    granularity as a bare command target (this module can't distinguish which BEHAVIOUR of a
 *    command a document triggers, only that the command appears at all).
 */
import type { DocumentLine, GcodeDocument } from "../document.js";
import { expressionsOfLine } from "../document.js";
import type { ExprNode } from "../expr/parse.js";
import { OBJECT_MODEL_PATHS } from "../objectmodel/schema.js";
import { compareFirmwareVersions } from "../versionCompare.js";
import { changesBetween, type DirectedChangeEvent } from "./changes.js";
import { targetKey, type ChangeEvent } from "./schema.js";

export interface ImpactFinding {
	event: ChangeEvent;
	direction: "upgrade" | "downgrade";
	/** 0-based line index. */
	line: number;
	/** Absolute offsets into `doc.text` (the same coordinates `Diagnostic` uses). Command and parameter
	 *  spans used to be line-relative here while path/syntax spans were absolute, which put every
	 *  `release/impact` squiggle past line 0 in the wrong place. */
	start: number;
	end: number;
	message: string;
}

function message(event: ChangeEvent, direction: "upgrade" | "downgrade"): string {
	const verb = direction === "upgrade"
		? (event.kind === "removed" ? "will stop working" : event.kind === "deprecated" ? "is deprecated" : "changes")
		: (event.kind === "added" ? "is not available" : event.kind === "deprecated" ? "was not yet deprecated" : "behaves differently");
	return `${event.description} (${verb} at ${direction === "upgrade" ? "the target version" : "the target (older) version"})`;
}

/** The `syntax` features this module can actually recognise in an expression's own AST. */
const RECOGNISABLE_SYNTAX_FEATURES: ReadonlySet<string> = new Set(["array-literal", "array-concat", "exists-argument-forms", "object-array-to-variable"]);

/**
 * Whether `impactOf` can EVER report `event` against a document: a command, parameter or object-model path
 * target always; a `syntax` target only for the features above; a `behaviour` target only when it names a
 * `code`. Anything else is skipped silently by `impactOf`, so a UI that summarises "N known changes checked"
 * needs this to say how many it could not check (`scanImpact`'s `undetectable`).
 */
export function isDetectable(event: ChangeEvent): boolean {
	switch (event.target.type) {
		case "command":
		case "parameter":
		case "objectModelPath": return true;
		case "syntax": return RECOGNISABLE_SYNTAX_FEATURES.has(event.target.feature);
		case "behaviour": return event.target.code !== undefined;
	}
}

/** Why an event is not detectable, or `null` when it is (`scripts/audit-detectability.mjs` groups by this). */
export function undetectableReason(event: ChangeEvent): string | null {
	if (isDetectable(event)) return null;
	if (event.target.type === "syntax") return `syntax feature "${event.target.feature}" has no matcher`;
	return "behaviour target names no command code";
}

/**
 * True when `node` can never evaluate to an array, so a `^` with it on either side concatenates text in every release.
 * RRF concatenates arrays only when BOTH operands are arrays, and otherwise converts both to text
 * (RRF 3.7.1 GCodes/GCodeBuffer/ExpressionParser.cpp:737-829 Concat; :725-727 case '^'). A string or number literal,
 * a named constant, an arithmetic/comparison/logical result, `#x`/`-x`/`!x`, and a `^` that is itself provably text are
 * never arrays; a variable, object-model path, function call or array literal might be, and keeps the finding.
 */
function provablyNotArray(node: ExprNode): boolean {
	switch (node.type) {
		case "string": case "number": return true;
		case "constant": return node.name !== "input"; // input is whatever an M292 R{...} reply held (GCodeBuffer.cpp:1315 m291Result = rslt)
		case "unary": return true; // '#' length, '-' negation, '!' not, '+' numeric: none yields an array
		case "binary": return node.op === "^" ? provablyNotArray(node.left) || provablyNotArray(node.right) : true;
		case "ternary": return provablyNotArray(node.then) && provablyNotArray(node.else);
		default: return false;
	}
}

/** Array depth by schema path, and the arrays whose items are objects (the schema lists members under `<path>[]`). */
let arrayShapes: { depth: Map<string, number>; ofObjects: Set<string> } | null = null;

function shapes(): NonNullable<typeof arrayShapes> {
	if (arrayShapes === null) {
		arrayShapes = { depth: new Map(), ofObjects: new Set() };
		for (const entry of OBJECT_MODEL_PATHS) {
			if (entry.array !== undefined) arrayShapes.depth.set(entry.path, entry.array);
			const member = entry.path.lastIndexOf("[].");
			if (member !== -1) arrayShapes.ofObjects.add(entry.path.slice(0, member));
		}
	}
	return arrayShapes;
}

/** Whether `node`, as the whole value of an assignment, is an object-model array RRF 3.7.1 refuses to copy into a variable. */
function isObjectArrayValue(node: ExprNode): boolean {
	if (node.type !== "path") return false;
	let path = "";
	for (const segment of node.segments) path += typeof segment === "string" ? `${path === "" ? "" : "."}${segment}` : "[]";
	const base = path.replace(/(\[\])+$/, "");
	const indexed = (path.length - base.length) / 2;
	const { depth, ofObjects } = shapes();
	const left = (depth.get(base) ?? 0) - indexed;
	// Two levels left: the items are arrays. One left: refused only when the items are objects.
	return left >= 2 || (left === 1 && ofObjects.has(base));
}

function walkForSyntax(node: ExprNode, line: number, out: Array<{ feature: string; start: number; end: number }>): void {
	if (node.type === "array") {
		out.push({ feature: "array-literal", start: node.start, end: node.end });
		for (const item of node.items) walkForSyntax(item, line, out);
	} else if (node.type === "binary") {
		if (node.op === "^" && !provablyNotArray(node.left) && !provablyNotArray(node.right)) out.push({ feature: "array-concat", start: node.start, end: node.end });
		walkForSyntax(node.left, line, out);
		walkForSyntax(node.right, line, out);
	} else if (node.type === "unary") {
		walkForSyntax(node.operand, line, out);
	} else if (node.type === "ternary") {
		walkForSyntax(node.test, line, out);
		walkForSyntax(node.then, line, out);
		walkForSyntax(node.else, line, out);
	} else if (node.type === "call") {
		// `exists(#x)` and `exists(x[0])`: the forms RRF 3.7.0-alpha.2 began accepting on a non-array x.
		if (node.name === "exists" && node.args.length === 1) {
			const arg = node.args[0];
			if ((arg.type === "unary" && arg.op === "#") || (arg.type === "path" && arg.segments.some((seg) => typeof seg !== "string"))) {
				out.push({ feature: "exists-argument-forms", start: node.start, end: node.end });
			}
		}
		for (const arg of node.args) walkForSyntax(arg, line, out);
	} else if (node.type === "path") {
		for (const seg of node.segments) if (typeof seg !== "string") walkForSyntax(seg, line, out);
	}
}

function matchesCommand(line: DocumentLine, code: string): Array<{ start: number; end: number }> {
	return line.commands.filter((c) => c.code === code).map((c) => ({ start: line.start + c.start, end: line.start + c.end }));
}

/** Commands of `code` on the line that don't give `letter` at all (a `{...}` value still counts as given). */
function matchesMissingParameter(line: DocumentLine, code: string, letter: string, alsoAbsent: ReadonlyArray<string> = []): Array<{ start: number; end: number }> {
	const absent = [letter, ...alsoAbsent].map((l) => l.toUpperCase());
	return line.commands
		.filter((c) => c.code === code && !c.params.some((p) => absent.includes(p.letter.toUpperCase())))
		.map((c) => ({ start: line.start + c.start, end: line.start + c.end }));
}

/** Whether a parameter's raw value text is one of `values`: a number compares numerically (`03` is `3`), text
 *  case-insensitively with its surrounding quotes dropped. A `{...}` expression, a bare letter and anything
 *  else not a plain literal never match - the file does not say what they evaluate to. */
function valueIsOneOf(raw: string, values: ReadonlyArray<string>): boolean {
	const text = raw.trim();
	if (text.length === 0 || text.startsWith("{")) return false;
	const unquoted = text.length >= 2 && text.startsWith('"') && text.endsWith('"') ? text.slice(1, -1).replace(/""/g, '"') : text;
	const asNumber = unquoted === text && unquoted !== "" ? Number(unquoted) : NaN;
	return values.some((v) => v.length > 1 && v.endsWith("*") ? unquoted.toLowerCase().startsWith(v.slice(0, -1).toLowerCase()) : (Number.isFinite(asNumber) && Number.isFinite(Number(v)) && v.trim() !== "" ? Number(v) === asNumber : v.toLowerCase() === unquoted.toLowerCase()));
}

/** The extra conditions a `parameter` target can carry besides its letter (`ChangeEventTarget`). */
interface ParameterConditions {
	whenValue?: ReadonlyArray<string>;
	whenCompanion?: { letter: string; values: ReadonlyArray<string> };
	whenElements?: ReadonlyArray<number>;
}

/** Number of colon-separated elements in a literal value, or `null` for an expression (`{...}`) or nothing at all. */
function elementCount(raw: string): number | null {
	const text = raw.trim();
	if (text.length === 0 || text.startsWith("{")) return null;
	return text.split(":").length;
}

function matchesParameter(line: DocumentLine, code: string, letter: string, when: ParameterConditions = {}): Array<{ start: number; end: number }> {
	const spans: Array<{ start: number; end: number }> = [];
	for (const cmd of line.commands) {
		if (cmd.code !== code) continue;
		if (when.whenCompanion !== undefined) {
			const companion = cmd.params.find((p) => p.letter.toUpperCase() === when.whenCompanion!.letter.toUpperCase());
			if (companion === undefined || !valueIsOneOf(companion.value, when.whenCompanion.values)) continue;
		}
		for (const p of cmd.params) {
			if (p.letter.toUpperCase() !== letter.toUpperCase()) continue;
			if (when.whenValue !== undefined && !valueIsOneOf(p.value, when.whenValue)) continue;
			if (when.whenElements !== undefined) {
				const n = elementCount(p.value);
				if (n === null || !when.whenElements.includes(n)) continue;
			}
			spans.push({ start: line.start + p.start, end: line.start + p.end });
		}
	}
	return spans;
}

/**
 * A user can jump between ANY two tagged (or hypothetical, e.g. "3.7.0-rc.1+1") RRF versions in one
 * check - `changesBetween` already returns every event in the range, not just ones at versions this
 * package happens to have other data for. That means the same target can appear more than once in one
 * `events` list if RRF changed it, then changed it AGAIN, before the query's destination version - the
 * real case this collapses: M955's P is capped to 0 at 3.7.0-rc.1, then uncapped at 3.7.0-rc.1+1.
 * Jumping straight from 3.7.0-beta.3 to 3.7.0-rc.1+1 must not warn about the capping - it's already
 * gone again by the time the file lands there. Grouped by `targetKey` (so two events must target the
 * exact same thing to collapse together - see that function's own doc comment for why that matters),
 * keeping whichever is closest to the DESTINATION version: upgrading, that's the latest (its version is
 * literally what's true once you arrive); downgrading, it's the earliest (crossing back below it undoes
 * everything after it at once, so the earliest is the first - and only - thing that actually changes).
 * `changesBetween` itself is left returning the full, uncollapsed history - this collapsing is specific
 * to "does my file need attention right now", which is what `impactOf` answers.
 */
export function collapseSuperseded(events: ReadonlyArray<DirectedChangeEvent>): ReadonlyArray<DirectedChangeEvent> {
	if (events.length <= 1) return events;
	const direction = events[0].direction; // one changesBetween() call, so every event shares a direction
	const byTarget = new Map<string, DirectedChangeEvent>();
	for (const e of events) {
		const key = targetKey(e.target);
		const existing = byTarget.get(key);
		if (existing === undefined) {
			byTarget.set(key, e);
			continue;
		}
		const eIsNewer = compareFirmwareVersions(e.version, existing.version) > 0;
		if (direction === "upgrade" ? eIsNewer : !eIsNewer) {
			byTarget.set(key, e);
		}
	}
	return [...byTarget.values()].sort((a, b) => compareFirmwareVersions(a.version, b.version) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

/**
 * Every `ImpactFinding` from applying `changesBetween(fromVersion, toVersion)` to `doc` - a command,
 * parameter, object-model path or recognisable syntax feature the document actually uses that also
 * changed somewhere in that version range. See this module's own header for exactly what "somewhere
 * in that range" can and can't detect, and `collapseSuperseded` above for how a target changed more
 * than once in the same range is handled.
 */
export function impactOf(doc: GcodeDocument, fromVersion: string, toVersion: string): ReadonlyArray<ImpactFinding> {
	const events = collapseSuperseded(changesBetween(fromVersion, toVersion));
	if (events.length === 0) return [];

	const commandEvents = events
		.map((e) => ({ event: e, code: e.target.type === "command" ? e.target.code : e.target.type === "behaviour" ? e.target.code : undefined }))
		.filter((x): x is { event: (typeof events)[number]; code: string } => x.code !== undefined);
	const paramEvents = events.filter((e) => e.target.type === "parameter");
	const pathEvents = events.filter((e) => e.target.type === "objectModelPath");
	const syntaxEvents = events.filter((e) => e.target.type === "syntax" && RECOGNISABLE_SYNTAX_FEATURES.has(e.target.feature));

	const findings: Array<ImpactFinding> = [];

	for (const line of doc.lines) {
		for (const { event, code } of commandEvents) {
			for (const span of matchesCommand(line, code)) {
				findings.push({ event, direction: event.direction, line: line.index, start: span.start, end: span.end, message: message(event, event.direction) });
			}
		}
		for (const event of paramEvents) {
			if (event.target.type !== "parameter") continue;
			if (event.target.whenAbsent === "upgrade" && event.direction === "downgrade") continue;
			const spans = event.target.whenAbsent !== undefined
				? matchesMissingParameter(line, event.target.code, event.target.letter, event.target.alsoAbsent)
				: matchesParameter(line, event.target.code, event.target.letter, event.target);
			for (const span of spans) {
				findings.push({ event, direction: event.direction, line: line.index, start: span.start, end: span.end, message: message(event, event.direction) });
			}
		}

		if (pathEvents.length === 0 && syntaxEvents.length === 0) continue;
		const assigns = line.meta === "var" || line.meta === "global" || line.meta === "set";
		for (const { source, expression } of expressionsOfLine(doc, line.index)) {
			for (const event of pathEvents) {
				if (event.target.type !== "objectModelPath") continue;
				for (const ref of expression.objectModelPaths) {
					if (ref.path === event.target.path || ref.path.replace(/(\[\])+$/, "") === event.target.path) {
						findings.push({ event, direction: event.direction, line: line.index, start: ref.start, end: ref.end, message: message(event, event.direction) });
					}
				}
			}
			if (syntaxEvents.length > 0) {
				const found: Array<{ feature: string; start: number; end: number }> = [];
				walkForSyntax(expression.ast, line.index, found);
				if (assigns && source.kind === "meta" && isObjectArrayValue(expression.ast)) {
					found.push({ feature: "object-array-to-variable", start: expression.ast.start, end: expression.ast.end });
				}
				for (const event of syntaxEvents) {
					if (event.target.type !== "syntax") continue;
					for (const hit of found) {
						if (hit.feature === event.target.feature) {
							const msg = event.target.feature === "array-concat"
								? `${message(event, event.direction)} - only if both sides of ^ here are arrays`
								: message(event, event.direction);
							findings.push({ event, direction: event.direction, line: line.index, start: hit.start, end: hit.end, message: msg });
						}
					}
				}
			}
		}
	}

	return findings;
}
