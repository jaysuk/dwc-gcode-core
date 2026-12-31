/**
 * Which `var` and `global` variables are known to exist at each place a file mentions one, following the
 * file the way RRF runs it. Nothing is evaluated: a condition only counts for what `exists()` says in it.
 *
 * The rules, from RRF 3.7.1 source:
 * - `var`/`global` creates a variable and fails if it already exists; `set` fails if it doesn't
 *   (GCodes/GCodeBuffer/StringParser.cpp ProcessVarOrGlobalCommand, ProcessSetCommand).
 * - A `var` belongs to the block it was created in and is deleted when that block ends (GCodes/
 *   GCodeMachineState.cpp EndBlock -> VariableSet::EndScope). ANY deeper indentation starts a block, with or
 *   without an `if`/`while` above it (StringParser.cpp CheckMetaCommand, CreateBlock), and a loop's body ends every round.
 * - A macro starts with only its own parameters: it can't see its caller's `var`s (GCodes/GCodes.cpp
 *   DoFileMacroWithParameters, AssignFrom(initialVariables)). Globals are machine-wide and never deleted.
 * - `&`, `|` and `?:` don't evaluate the side they don't need, so a variable there may be missing
 *   (GCodes/GCodeBuffer/ExpressionParser.cpp ParseInternal, `evaluate && val.bVal`).
 * - `exists(...)` is the one place a missing variable is not an error (GetVariableValue, WantExists).
 *
 * A condition met twice is taken to have the same answer both times, unless a `set` in between changes what it
 * reads: a global created under `if #sensors.filamentMonitors > 0` is there under that same `if` later on. The
 * object model can change in between, so such a global is `"unknown"`, not `"defined"`.
 */

import { expressionsOfLine, type DocumentLine, type GcodeDocument } from "./document.js";
import { parseExpression, type ExprNode } from "./expr/parse.js";
import { parseAssignment } from "./meta.js";

/** `"maybe"`: exists on some of the ways to get here. `"unknown"`: nothing in what was followed says. */
export type VariableStatus = "defined" | "undefined" | "maybe" | "unknown";

export interface GlobalsState {
	known: ReadonlyMap<string, VariableStatus>;
	/** The status of every global not in `known`. */
	others: "undefined" | "unknown";
	/**
	 * For a `"maybe"` global, the conditions under which it is missing, as far as they are known: each entry is
	 * one way to have got here without it. Made by `traceVariables`; pass it along, don't read it.
	 */
	missingWhen?: ReadonlyMap<string, ReadonlyArray<Conditions>>;
}

/** Conditions and what each turned out to be, written the way `conditionKey` does. */
export type Conditions = ReadonlyMap<string, boolean>;

export interface VariableSite {
	scope: "var" | "global";
	name: string;
	/** `"exists"` is the variable inside `exists(...)`, which may be missing. */
	role: "use" | "set" | "declare" | "exists";
	/** 0-based, as `DocumentLine.index`. */
	line: number;
	/** Absolute offsets into the document's text. */
	start: number;
	end: number;
	/** Whether the variable exists just before this site runs. */
	status: VariableStatus;
	/** False for a site that never runs, e.g. after an unconditional `M99`. */
	reachable: boolean;
}

export interface VariableTrace {
	/** In file order. */
	sites: ReadonlyArray<VariableSite>;
	/** The globals when the file returns to its caller; null when it never does (it always aborts). */
	exit: GlobalsState | null;
}

export interface TraceOptions {
	/** The globals when the file starts. Default: nothing is known. */
	globals?: GlobalsState;
	/**
	 * Called after each line of G/M/T commands, any of which may run a macro that creates globals. Returns the
	 * globals afterwards, or null when the line never returns. `final` is false while a loop is still being worked
	 * out: its lines are gone through more than once, and only the last time counts. Default: `forgetMissing`.
	 */
	afterCommands?: (line: number, globals: GlobalsState, final: boolean) => GlobalsState | null;
	/** The answer to a condition, or part of one, that the caller knows, e.g. `fileexists(...)`; null when it doesn't. */
	knownCondition?: (node: ExprNode) => boolean | null;
}

export const UNKNOWN_GLOBALS: GlobalsState = { known: new Map(), others: "unknown" };

/** What is still known once something unseen may have created globals: the ones that exist, and no more. */
export function forgetMissing(globals: GlobalsState): GlobalsState {
	let known = globals.known;
	if ([...known.values()].some((s) => s !== "defined")) known = new Map([...known].filter(([, s]) => s === "defined"));
	return known === globals.known && globals.others === "unknown" ? globals : { known, others: "unknown" };
}

/** Forgets the conditions that read any of these globals, for when something unseen may have `set` them. */
export function forgetConditions(globals: GlobalsState, names: Iterable<string>): GlobalsState {
	const all = [...names];
	return all.length === 0 ? globals : withoutConditions(globals, mentioning(`global\\.(?:${all.join("|")})`));
}

const mentioning = (what: string): RegExp => new RegExp(`(?<![A-Za-z0-9_.])${what}(?![A-Za-z0-9_])`);

function dropKeys(conditions: Conditions, about: RegExp): Conditions {
	return [...conditions.keys()].some((k) => about.test(k)) ? new Map([...conditions].filter(([k]) => !about.test(k))) : conditions;
}

function withoutConditions(globals: GlobalsState, about: RegExp): GlobalsState {
	if (globals.missingWhen === undefined) return globals;
	let changed = false;
	const missingWhen = new Map([...globals.missingWhen].map(([name, ways]) => [name, ways.map((way) => {
		const kept = dropKeys(way, about);
		changed ||= kept !== way;
		return kept;
	})]));
	return changed ? { ...globals, missingWhen } : globals;
}

const NO_CONDITIONS: Conditions = new Map();
const ABOUT_PARAMETERS = /(?<![A-Za-z0-9_.])param\./;
const ABOUT_GLOBALS = /(?<![A-Za-z0-9_.])global\./;
const MAX_WAYS = 16;

/** Whether `a` and `b` can't both hold: a different answer, or an `&&` that is false in `a` with every part true in `b`. */
function contradicts(a: Conditions, b: Conditions): boolean {
	return [...a].some(([key, truth]) => b.has(key) ? b.get(key) !== truth
		: !truth && key.startsWith("&") && (JSON.parse(key.slice(1)) as Array<string>).every((part) => (part.startsWith("!") ? b.get(part.slice(1)) === false : b.get(part) === true)));
}

/** The ways to be here without this global, given what is known to be true here. */
function waysMissing(globals: GlobalsState, name: string, facts: Conditions): ReadonlyArray<Conditions> {
	const status = globalStatus(globals, name);
	if (status === "defined") return [];
	const ways = status === "maybe" ? globals.missingWhen?.get(name) : undefined;
	if (ways === undefined) return [facts];
	const possible = ways.filter((way) => !contradicts(way, facts) && !contradicts(facts, way));
	return facts.size === 0 ? possible : possible.map((way) => new Map([...way, ...facts]));
}

const inOrder = (way: Conditions): string => JSON.stringify([...way].sort(([a], [b]) => (a < b ? -1 : 1)));
const waysKey = (globals: GlobalsState): string => JSON.stringify([...globals.missingWhen ?? []].sort(([a], [b]) => (a < b ? -1 : 1))
	.map(([name, ways]) => [name, ways.map(inOrder).sort()]));

/** A text that is the same for two states that say the same. */
export function globalsKey(globals: GlobalsState): string {
	return JSON.stringify([globals.others, [...globals.known].sort(([a], [b]) => (a < b ? -1 : 1)), waysKey(globals)]);
}

export function globalStatus(globals: GlobalsState, name: string): VariableStatus {
	return globals.known.get(name) ?? globals.others;
}

function joinStatus(a: VariableStatus, b: VariableStatus): VariableStatus {
	if (a === b) return a;
	return a === "unknown" || b === "unknown" ? "unknown" : "maybe";
}

/** What is known where two ways of getting to the same point meet. */
export function joinGlobals(a: GlobalsState, b: GlobalsState): GlobalsState {
	return joinKnowing(a, NO_CONDITIONS, b, NO_CONDITIONS);
}

function joinKnowing(a: GlobalsState, aFacts: Conditions, b: GlobalsState, bFacts: Conditions): GlobalsState {
	if (a === b) return a;
	const known = new Map<string, VariableStatus>();
	const missingWhen = new Map<string, ReadonlyArray<Conditions>>();
	for (const name of new Set([...a.known.keys(), ...b.known.keys()])) {
		const status = joinStatus(globalStatus(a, name), globalStatus(b, name));
		known.set(name, status);
		if (status !== "maybe") continue;
		const ways = [...new Map([...waysMissing(a, name, aFacts), ...waysMissing(b, name, bFacts)].map((way) => [inOrder(way), way])).values()];
		// Missing whatever the conditions, or in too many ways to keep: a plain "maybe".
		if (ways.length <= MAX_WAYS && ways.every((way) => way.size > 0)) missingWhen.set(name, ways);
	}
	return { known, others: a.others === b.others ? a.others : "unknown", ...(missingWhen.size > 0 ? { missingWhen } : {}) };
}

interface State {
	reachable: boolean;
	globals: GlobalsState;
	/** The `var`s that exist, each with the block depth it belongs to. */
	vars: ReadonlyMap<string, number>;
	/** The expression a `var` was last given, so `var ok = exists(global.x)` then `if var.ok` is understood. */
	values: ReadonlyMap<string, VarValue>;
	/** The conditions known to be true or false here. */
	facts: Conditions;
}

/** `key` is the expression's `conditionKey` at the time, which holds even if the `var`s it reads change later. */
interface VarValue { node: ExprNode; key: string | null }

const negated = (key: string): string => (key.startsWith("!") ? key.slice(1) : `!${key}`);

/**
 * An expression written one way however it was typed (`#x > 0`, `0 < #x`, `#x != 0` and `#x >= 1` are the same),
 * with a leading `!` when it is the opposite of another. `var`s are replaced by what they hold. Null when the
 * same text could mean something else elsewhere in the file.
 */
function conditionKey(node: ExprNode, varKey: (name: string) => string | null): string | null {
	const of = (n: ExprNode): string | null => conditionKey(n, varKey);
	const all = (nodes: ReadonlyArray<ExprNode>): Array<string> | null => {
		const keys = nodes.map(of);
		return keys.every((k): k is string => k !== null) ? keys : null;
	};
	switch (node.type) {
		case "number": return String(node.value);
		case "string": return JSON.stringify(node.value);
		case "constant": return ["iterations", "result", "line", "input"].includes(node.name) ? null : node.name;
		case "error": return null;
		case "array": { const items = all(node.items); return items && `{${items.join(",")}}`; }
		case "call": { const args = node.name === "random" || existsArgument(node)?.type === "path" && variablePath(existsArgument(node)!) !== null ? null : all(node.args); return args && `${node.name}(${args.join(",")})`; }
		case "ternary": { const parts = all([node.test, node.then, node.else]); return parts && `(${parts.join("?")})`; }
		case "unary": { const k = of(node.operand); return k === null ? null : node.op === "!" ? negated(k) : `${node.op}(${k})`; }
		case "path": {
			if (node.root === "var") return node.segments.length === 2 && typeof node.segments[1] === "string" ? varKey(node.segments[1]) : null;
			let path = "";
			for (const segment of node.segments) {
				const k = typeof segment === "string" ? segment : of(segment);
				if (k === null) return null;
				path += typeof segment === "string" ? (path === "" ? k : `.${k}`) : `[${k}]`;
			}
			return path;
		}
		case "binary": {
			const l = of(node.left), r = of(node.right);
			if (l === null || r === null) return null;
			// `a || b` is the opposite of `!a && !b`.
			if (node.op === "&") return allOf([l, r]);
			if (node.op === "|") return negated(allOf([negated(l), negated(r)]));
			const length = (k: string): boolean => k.startsWith("#(");
			const equal = (): string => (l === "0" && length(r) ? `!(0<${r})` : r === "0" && length(l) ? `!(0<${l})` : `(${[l, r].sort().join("=")})`);
			const less = (a: string, b: string): string => (b === "1" && length(a) ? `!(0<${a})` : `(${a}<${b})`);
			switch (node.op) {
				case "=": return equal();
				case "!=": return negated(equal());
				case "<": return less(l, r);
				case ">": return less(r, l);
				case "<=": return negated(less(r, l));
				case ">=": return negated(less(l, r));
				default: return `(${l}${node.op}${r})`;
			}
		}
	}
}

/** An `&&`, with its parts in a fixed order so that `a && (b && c)` is `c && a && b`. */
function allOf(keys: ReadonlyArray<string>): string {
	const parts = keys.flatMap((k) => (k.startsWith("&") ? JSON.parse(k.slice(1)) as Array<string> : [k]));
	return `&${JSON.stringify([...new Set(parts)].sort())}`;
}

function withFact(s: State, key: string | null, truth: boolean): State {
	if (key === null) return s;
	const plain = key.startsWith("!") ? key.slice(1) : key;
	const value = plain === key ? truth : !truth;
	return s.facts.get(plain) === value ? s : { ...s, facts: new Map(s.facts).set(plain, value) };
}

/** `set global.x = ...`: a condition that reads it may now have another answer. */
function afterSet(s: State, name: string): State {
	const about = mentioning(`global\\.${name}`);
	const values = [...s.values.values()].some((v) => v.key !== null && about.test(v.key))
		? new Map([...s.values].map(([n, v]) => [n, v.key !== null && about.test(v.key) ? { ...v, key: null } : v])) : s.values;
	return { ...s, facts: dropKeys(s.facts, about), values, globals: withoutConditions(s.globals, about) };
}

function join(a: State, b: State): State {
	if (!a.reachable) return b;
	if (!b.reachable || a === b) return a;
	return {
		reachable: true,
		globals: joinKnowing(a.globals, a.facts, b.globals, b.facts),
		vars: a.vars === b.vars ? a.vars : new Map([...a.vars].filter(([name]) => b.vars.has(name))),
		values: a.values === b.values ? a.values : new Map([...a.values].filter(([name, value]) => b.values.get(name) === value)),
		facts: a.facts === b.facts ? a.facts : new Map([...a.facts].filter(([key, truth]) => b.facts.get(key) === truth)),
	};
}

function sameGlobals(a: GlobalsState, b: GlobalsState): boolean {
	return a.others === b.others && [...a.known.keys(), ...b.known.keys()].every((n) => globalStatus(a, n) === globalStatus(b, n))
		&& waysKey(a) === waysKey(b);
}

const stopped = (s: State): State => (s.reachable ? { ...s, reachable: false } : s);

function withGlobal(s: State, name: string, status: VariableStatus): State {
	if (globalStatus(s.globals, name) === status) return s;
	const { missingWhen, ...rest } = s.globals;
	return { ...s, globals: { ...rest, known: new Map(rest.known).set(name, status), ...(missingWhen === undefined ? {} : { missingWhen: without(missingWhen, name) }) } };
}

function without<V>(map: ReadonlyMap<string, V>, name: string): ReadonlyMap<string, V> {
	if (!map.has(name)) return map;
	const copy = new Map(map);
	copy.delete(name);
	return copy;
}

/** The state once the block at `depth + 1` and everything inside it has ended. */
function endScope(s: State, depth: number): State {
	const ended = [...s.vars].filter(([, d]) => d > depth).map(([name]) => name);
	if (ended.length === 0) return s;
	return {
		...s,
		vars: new Map([...s.vars].filter(([name]) => !ended.includes(name))),
		values: new Map([...s.values].filter(([name]) => !ended.includes(name))),
	};
}

interface VariablePath { scope: "var" | "global"; name: string; indexed: boolean }

function variablePath(node: ExprNode): VariablePath | null {
	if (node.type !== "path" || (node.root !== "var" && node.root !== "global")) return null;
	const name = node.segments[1];
	return typeof name === "string" && name !== "" ? { scope: node.root, name, indexed: node.segments.length > 2 } : null;
}

/** The path in `exists(path)` or `exists(#path)`. */
function existsArgument(node: ExprNode): ExprNode | null {
	if (node.type !== "call" || node.name !== "exists" || node.args.length !== 1) return null;
	const arg = node.args[0];
	return arg.type === "unary" && arg.op === "#" ? arg.operand : arg;
}

const boolOf = (node: ExprNode): boolean | null => (node.type === "constant" && (node.name === "true" || node.name === "false") ? node.name === "true" : null);

interface Loop { depth: number; breaks: State | null; continues: State | null }

class Tracer {
	readonly sites: Array<VariableSite> = [];
	private readonly lines: ReadonlyArray<DocumentLine>;
	private exit: State | null = null;
	/** More than 0 while a loop is being worked out. */
	private rehearsing = 0;
	private i = 0;

	constructor(private readonly doc: GcodeDocument, private readonly afterCommands: NonNullable<TraceOptions["afterCommands"]>,
		private readonly knownCondition: NonNullable<TraceOptions["knownCondition"]>) {
		this.lines = doc.lines.filter((l) => l.kind !== "blank" && l.kind !== "comment");
	}

	run(globals: GlobalsState): VariableTrace {
		const end = this.block(0, 0, { reachable: true, globals, vars: new Map(), values: new Map(), facts: NO_CONDITIONS }, null);
		this.leave(end);
		// Another file's `param.X` is another parameter.
		return { sites: this.sites, exit: this.exit === null ? null : withoutConditions((this.exit as State).globals, ABOUT_PARAMETERS) };
	}

	/** `node` turned out `truth`. An older value (`following`) may read variables that have changed since. */
	private learn(node: ExprNode, s: State, truth: boolean, following: ReadonlySet<string>): State {
		const key = conditionKey(node, (name) => (following.size > 0 ? null : s.values.get(name)?.key ?? null));
		return key !== null && following.size > 0 && ABOUT_GLOBALS.test(key) ? s : withFact(s, key, truth);
	}

	/** The state, given that `node` turned out `truth`. Unreachable when it can't have. */
	private assume(node: ExprNode, s: State, truth: boolean, following: ReadonlySet<string> = new Set()): State {
		const literal = boolOf(node) ?? this.knownCondition(node);
		if (literal !== null) return literal === truth ? s : stopped(s);

		const tested = existsArgument(node);
		if (tested !== null) {
			const v = variablePath(tested);
			if (v === null) return this.learn(node, s, truth, following);
			const status = v.scope === "global" ? globalStatus(s.globals, v.name) : s.vars.has(v.name) ? "defined" : "undefined";
			if (truth) {
				if (status === "undefined") return stopped(s);
				return v.scope === "global" ? withGlobal(s, v.name, "defined") : s;
			}
			if (v.indexed) return s; // the variable may be there and the element not
			if (status === "defined") return stopped(s);
			return v.scope === "global" ? withGlobal(s, v.name, "undefined") : s;
		}

		if (node.type === "unary" && node.op === "!") return this.assume(node.operand, s, !truth, following);
		if (node.type === "binary") {
			const both = (want: boolean): State => this.assume(node.right, this.assume(node.left, s, want, following), want, following);
			const either = (want: boolean): State => join(this.assume(node.left, s, want, following), this.assume(node.right, this.assume(node.left, s, !want, following), want, following));
			if (node.op === "&") return truth ? both(true) : this.learn(node, either(false), false, following);
			if (node.op === "|") return truth ? this.learn(node, either(true), true, following) : both(false);
			if (node.op === "=" || node.op === "!=") {
				const same = truth === (node.op === "=");
				const right = boolOf(node.right);
				if (right !== null) return this.assume(node.left, s, right === same, following);
				const left = boolOf(node.left);
				if (left !== null) return this.assume(node.right, s, left === same, following);
			}
			return this.learn(node, s, truth, following);
		}
		if (node.type === "ternary") {
			return join(
				this.assume(node.then, this.assume(node.test, s, true, following), truth, following),
				this.assume(node.else, this.assume(node.test, s, false, following), truth, following),
			);
		}

		const v = variablePath(node);
		if (v?.scope === "var" && !v.indexed && !following.has(v.name)) {
			const value = s.values.get(v.name);
			if (value === undefined) return s;
			// The value was worked out earlier: a global that existed then still does, but one that didn't may do now.
			const then = this.assume(value.node, { ...s, reachable: true }, truth, new Set(following).add(v.name));
			let out = s;
			for (const [name, status] of then.globals.known) if (then.reachable && status === "defined") out = withGlobal(out, name, "defined");
			if (then.reachable) for (const [key, is] of then.facts) out = withFact(out, key, is);
			return withFact(out, value.key, truth);
		}
		return this.learn(node, s, truth, following);
	}

	private leave(s: State): void {
		if (s.reachable) this.exit = this.exit === null ? s : join(this.exit, s);
	}

	/** Runs every following line indented more than `indent`: one block, or several one after another. */
	private deeper(indent: number, depth: number, s: State, loop: Loop | null): State {
		while (this.i < this.lines.length && this.lines[this.i].indent > indent) {
			s = endScope(this.block(this.lines[this.i].indent, depth + 1, s, loop), depth);
		}
		return s;
	}

	private block(indent: number, depth: number, s: State, loop: Loop | null): State {
		while (this.i < this.lines.length && this.lines[this.i].indent >= indent) {
			const line = this.lines[this.i];
			if (line.indent > indent) {
				s = this.deeper(indent, depth, s, loop);
				continue;
			}
			this.i++;
			switch (line.meta) {
				case "if": s = this.ifChain(line, indent, depth, s, loop); break;
				case "while": s = this.loop(line, indent, depth, s); break;
				case "elif": case "else": // without its `if`, which RRF rejects: only don't trust what it contains
					s = join(this.deeper(indent, depth, this.expressions(line, s), loop), s);
					break;
				case "break": case "continue":
					if (loop !== null && s.reachable) {
						const left = endScope(s, loop.depth);
						const key = line.meta === "break" ? "breaks" : "continues";
						loop[key] = loop[key] === null ? left : join(loop[key], left);
					}
					s = stopped(s);
					break;
				case "abort": s = stopped(this.expressions(line, s)); break;
				case "var": case "global": case "set": s = this.assignment(line, depth, s); break;
				default: s = this.other(line, s);
			}
		}
		return s;
	}

	private condition(line: DocumentLine): ExprNode | null {
		return expressionsOfLine(this.doc, line.index)[0]?.expression.ast ?? null;
	}

	private ifChain(line: DocumentLine, indent: number, depth: number, s: State, loop: Loop | null): State {
		let done: State | null = null;
		for (;;) {
			const test = line.meta === "else" ? null : this.condition(line);
			s = this.expressions(line, s);
			const end = this.deeper(indent, depth, test === null ? s : this.assume(test, s, true), loop);
			done = done === null ? end : join(done, end);
			if (line.meta === "else") return done;
			if (test !== null) s = this.assume(test, s, false);
			const next = this.lines[this.i];
			if (next === undefined || next.indent !== indent || (next.meta !== "elif" && next.meta !== "else")) return join(done, s);
			line = next;
			this.i++;
		}
	}

	private loop(line: DocumentLine, indent: number, depth: number, entry: State): State {
		const body = this.i;
		const test = this.condition(line);
		// What a loop tests changes from round to round, or it would never end: nothing to remember it by.
		const tested = (s: State, truth: boolean): State => (test === null ? s : { ...this.assume(test, s, truth), facts: s.facts });
		const round = (head: State): { next: State; after: State } => {
			this.i = body;
			const loop: Loop = { depth, breaks: null, continues: null };
			const s = this.expressions(line, head);
			let next = this.deeper(indent, depth, tested(s, true), loop);
			if (loop.continues !== null) next = join(next, loop.continues);
			let after = tested(s, false);
			if (loop.breaks !== null) after = join(after, loop.breaks);
			return { next, after };
		};

		let head = entry;
		this.rehearsing++;
		// Each round can only make a status vaguer, and there are two steps down from any of them. The conditions
		// that go with a "maybe" can take longer, and are given up if they do.
		let settled = false;
		for (let n = 0; n < 6 && !settled; n++) {
			const joined = join(head, round(head).next);
			settled = sameGlobals(joined.globals, head.globals) && joined.values.size === head.values.size && joined.facts.size === head.facts.size;
			head = joined;
		}
		if (!settled) head = { ...head, facts: NO_CONDITIONS, globals: { known: head.globals.known, others: head.globals.others } };
		this.rehearsing--;
		return round(head).after;
	}

	private assignment(line: DocumentLine, depth: number, s: State): State {
		const a = parseAssignment(line.raw);
		if (line.meta === "set") {
			const target = setTarget(line);
			if (target === null) return s;
			this.record(target.scope, target.name, "set", line.index, line.start + target.start, line.start + target.end, s);
			for (const node of target.indices) this.visit(node, line.index, s);
			if (target.value !== null) this.visit(target.value, line.index, s);
			if (target.scope === "global") return afterSet(s, target.name);
			const values = without(s.values, target.name);
			const value = target.indices.length === 0 ? target.value : null;
			return { ...s, values: value === null ? values : new Map(values).set(target.name, this.valueOf(value, s)) };
		}
		if (a === null) return s;
		const scope = a.scope === "global" ? "global" : "var";
		this.record(scope, a.name, "declare", line.index, line.start + a.nameStart, line.start + a.nameEnd, s);
		const value = parseExpression(a.expression, line.start + a.expressionStart).ast;
		this.visit(value, line.index, s);
		if (scope === "global") return withGlobal(s, a.name, "defined");
		return {
			...s,
			vars: s.vars.has(a.name) ? s.vars : new Map(s.vars).set(a.name, depth),
			values: new Map(s.values).set(a.name, this.valueOf(value, s)),
		};
	}

	private valueOf(node: ExprNode, s: State): VarValue {
		return { node, key: conditionKey(node, (name) => s.values.get(name)?.key ?? null) };
	}

	private other(line: DocumentLine, s: State): State {
		s = this.expressions(line, s);
		if (line.commands.length === 0) return s;
		const returns = line.commands.some((c) => c.code === "M99");
		if (s.reachable && !(returns && line.commands.length === 1)) {
			const given = this.forCaller(s);
			const globals = this.afterCommands(line.index, given, this.rehearsing === 0);
			s = globals === null ? stopped(s) : globals === given ? s : { ...s, globals };
		}
		if (!returns) return s;
		this.leave(s);
		return stopped(s);
	}

	/** The globals as another file sees them: it doesn't know what is true here, so what follows from it is put in. */
	private forCaller(s: State): GlobalsState {
		const { missingWhen } = s.globals;
		if (missingWhen === undefined || missingWhen.size === 0) return s.globals;
		const narrowed = s.facts.size === 0 ? s.globals
			: { ...s.globals, missingWhen: new Map([...missingWhen.keys()].map((name) => [name, waysMissing(s.globals, name, s.facts)])) };
		return withoutConditions(narrowed, ABOUT_PARAMETERS);
	}

	private expressions(line: DocumentLine, s: State): State {
		for (const { expression } of expressionsOfLine(this.doc, line.index)) this.visit(expression.ast, line.index, s);
		return s;
	}

	private visit(node: ExprNode, line: number, s: State): void {
		switch (node.type) {
			case "path": this.path(node, "use", line, s); break;
			case "array": for (const item of node.items) this.visit(item, line, s); break;
			case "unary": this.visit(node.operand, line, s); break;
			case "binary":
				this.visit(node.left, line, s);
				this.visit(node.right, line, node.op === "&" ? this.assume(node.left, s, true) : node.op === "|" ? this.assume(node.left, s, false) : s);
				break;
			case "ternary":
				this.visit(node.test, line, s);
				this.visit(node.then, line, this.assume(node.test, s, true));
				this.visit(node.else, line, this.assume(node.test, s, false));
				break;
			case "call": {
				const tested = existsArgument(node);
				if (tested?.type === "path") this.path(tested, "exists", line, s);
				else for (const arg of node.args) this.visit(arg, line, s);
				break;
			}
		}
	}

	private path(node: Extract<ExprNode, { type: "path" }>, role: "use" | "exists", line: number, s: State): void {
		const v = variablePath(node);
		if (v !== null) this.record(v.scope, v.name, role, line, node.start, node.end, s);
		for (const segment of node.segments) if (typeof segment !== "string") this.visit(segment, line, s);
	}

	private record(scope: "var" | "global", name: string, role: VariableSite["role"], line: number, start: number, end: number, s: State): void {
		if (this.rehearsing > 0) return;
		let status = scope === "global" ? globalStatus(s.globals, name) : s.vars.has(name) ? "defined" : "undefined";
		if (scope === "global" && status === "maybe" && waysMissing(s.globals, name, s.facts).length === 0) status = "unknown";
		this.sites.push({ scope, name, role, line, start, end, status, reachable: s.reachable });
	}
}

/** `set var.x[i] = value`, element indices included (which `parseAssignment` leaves out). Offsets are within the line. */
function setTarget(line: DocumentLine): { scope: "var" | "global"; name: string; start: number; end: number; indices: Array<ExprNode>; value: ExprNode | null } | null {
	const content = line.comment === null ? line.raw : line.raw.slice(0, line.comment.start);
	const head = /^([ \t]*(?:[Nn]\d+[ \t]*)?set[ \t]+(var|global)\.)([A-Za-z][A-Za-z0-9_]*)/.exec(content);
	if (head === null) return null;
	const start = head[1].length;
	const end = start + head[3].length;
	const indices: Array<ExprNode> = [];
	let pos = end;
	const skipSpace = (): void => { while (content[pos] === " " || content[pos] === "\t") pos++; };
	for (skipSpace(); content[pos] === "["; skipSpace()) {
		const from = ++pos;
		let quoted = false;
		for (let nested = 0; pos < content.length; pos++) {
			const c = content[pos];
			if (c === "\"") quoted = !quoted;
			else if (quoted) continue;
			else if (c === "[") nested++;
			else if (c === "]" && nested-- === 0) break;
		}
		indices.push(parseExpression(content.slice(from, pos), line.start + from).ast);
		pos++;
	}
	const value = content[pos] === "=" && content.slice(pos + 1).trim() !== "" ? parseExpression(content.slice(pos + 1), line.start + pos + 1).ast : null;
	return { scope: head[2] as "var" | "global", name: head[3], start, end, indices, value };
}

const MENTIONS_VARIABLES = /\b(?:var|global)[.\s]/;

/** Follows a file and reports every `var` and `global` in it, with what is known about each at that point. */
export function traceVariables(doc: GcodeDocument, options: TraceOptions = {}): VariableTrace {
	const globals = options.globals ?? UNKNOWN_GLOBALS;
	// A sliced job is millions of lines with nothing to follow. A caller watching the commands needs them all.
	if (options.afterCommands === undefined && !MENTIONS_VARIABLES.test(doc.text)) return { sites: [], exit: forgetMissing(globals) };
	return new Tracer(doc, options.afterCommands ?? ((_line, g) => forgetMissing(g)), options.knownCondition ?? (() => null)).run(globals);
}
