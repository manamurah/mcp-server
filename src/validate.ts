/**
 * Tool-argument validation against each tool's own inputSchema (2.15.0).
 *
 * Only the JSON Schema subset the TOOLS catalogue uses is supported: type
 * (string / integer / number / array / boolean), enum, minimum/maximum,
 * minLength/maxLength, pattern (strings), items, minItems/maxItems, required and
 * additionalProperties:false. The returned `args` holds ONLY declared
 * properties, so an undeclared parameter (e.g. upstream's `dbg`) can never
 * reach manamurah.com.
 *
 * Lenient on things models commonly do: null/undefined, or an empty string
 * for an optional free-text (non-enum string) field, means "absent", a numeric string ("5") is accepted
 * for a number/integer field and coerced, a number is accepted for a string
 * field as its decimal text, and a string enum value that differs from one
 * member only in case, '-', '_' or spaces ('wet-market', 'runcit') is
 * replaced by that member.
 */

export interface SchemaProp {
	type?: string;
	enum?: readonly (string | number)[];
	minimum?: number;
	maximum?: number;
	minLength?: number;
	maxLength?: number;
	pattern?: string;
	items?: SchemaProp;
	minItems?: number;
	maxItems?: number;
}

export interface ObjectSchema {
	properties: Record<string, SchemaProp>;
	required?: string[];
}

export type ValidateResult =
	| { ok: true; args: Record<string, unknown> }
	| { ok: false; message: string };

type ValueResult = { ok: true; value: unknown } | { ok: false; message: string };

/** Clip caller-supplied text before echoing it back in an error message. */
function clip(s: string, n = 40): string {
	return s.length > n ? `${s.slice(0, n)}…` : s;
}

const NUMERIC = /^\s*-?\d+(\.\d+)?\s*$/;

/** Caller-facing wording for the patterns the catalogue uses. */
const PATTERN_HINT: Record<string, string> = {
	'^\\d{4}-\\d{2}-\\d{2}$': "a date in YYYY-MM-DD form (the Monday of the week), e.g. '2026-12-07'",
	'^\\d{4}-\\d{2}$': "a month in YYYY-MM form, e.g. '2026-11'",
};

const enumKey = (s: string): string => s.toLowerCase().replace(/[-_\s]/g, '');

/** The unique string member equal to `value` up to case, '-', '_' and spaces; else `value`. */
export function looseEnum(value: string, members: readonly (string | number)[]): string {
	if (members.includes(value)) return value;
	const k = enumKey(value);
	const hits = members.filter((m): m is string => typeof m === 'string' && enumKey(m) === k);
	return hits.length === 1 ? hits[0] : value;
}

function checkValue(name: string, v: unknown, p: SchemaProp): ValueResult {
	const fail = (why: string): ValueResult => ({ ok: false, message: `'${name}' ${why}` });
	let value = v;
	switch (p.type) {
		case 'integer':
		case 'number': {
			if (typeof value === 'string' && NUMERIC.test(value)) value = Number(value);
			if (typeof value !== 'number' || !Number.isFinite(value)) {
				return fail(`must be ${p.type === 'integer' ? 'an integer' : 'a number'}.`);
			}
			if (p.type === 'integer' && !Number.isInteger(value)) return fail('must be an integer.');
			if (p.minimum !== undefined && value < p.minimum) return fail(`must be >= ${p.minimum}.`);
			if (p.maximum !== undefined && value > p.maximum) return fail(`must be <= ${p.maximum}.`);
			break;
		}
		case 'string': {
			// Models sometimes send a code as a bare number; accept it as text.
			if (typeof value === 'number' && Number.isFinite(value)) value = String(value);
			if (typeof value !== 'string') return fail('must be a string.');
			// JSON Schema lengths count code points, not UTF-16 units.
			const len = [...value].length;
			if (p.minLength !== undefined && len < p.minLength) {
				return fail(`must be at least ${p.minLength} character(s).`);
			}
			if (p.maxLength !== undefined && len > p.maxLength) {
				return fail(`must be at most ${p.maxLength} characters.`);
			}
			if (p.enum) value = looseEnum(value, p.enum);
			if (p.pattern && !new RegExp(p.pattern).test(value as string)) {
				return fail(`must be ${PATTERN_HINT[p.pattern] ?? `in the form ${p.pattern}`}.`);
			}
			break;
		}
		case 'boolean': {
			if (typeof value !== 'boolean') return fail('must be true or false.');
			break;
		}
		case 'array': {
			if (!Array.isArray(value)) return fail('must be an array.');
			if (p.minItems !== undefined && value.length < p.minItems) {
				return fail(`needs at least ${p.minItems} item(s).`);
			}
			if (p.maxItems !== undefined && value.length > p.maxItems) {
				return fail(`allows at most ${p.maxItems} items.`);
			}
			if (p.items) {
				const out: unknown[] = [];
				for (let i = 0; i < value.length; i++) {
					const r = checkValue(`${name}[${i}]`, value[i], p.items);
					if (!r.ok) return r;
					out.push(r.value);
				}
				value = out;
			}
			break;
		}
		default:
			return fail('has an unsupported schema type.');
	}
	if (p.enum && !p.enum.includes(value as string | number)) {
		return fail(`must be one of: ${p.enum.join(', ')}.`);
	}
	return { ok: true, value };
}

export function validateArgs(schema: ObjectSchema, raw: unknown): ValidateResult {
	if (raw === undefined || raw === null) raw = {};
	if (typeof raw !== 'object' || Array.isArray(raw)) {
		return { ok: false, message: 'arguments must be a JSON object.' };
	}
	const props = schema.properties;
	const allowed = Object.keys(props);
	const args: Record<string, unknown> = {};
	for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
		if (!Object.prototype.hasOwnProperty.call(props, k)) {
			return {
				ok: false,
				message: `Unknown argument '${clip(k)}'. Allowed: ${allowed.join(', ') || '(none)'}.`,
			};
		}
		if (v === null || v === undefined) continue;
		// "" (or blanks) for an optional free-text field = absent. A required
		// string is not treated as absent: it goes on to the checks below, so
		// an empty one fails minLength, but a whitespace-only one passes it
		// (minLength counts the spaces). A blank number or enum is refused, so it never silently drops a filter.
		if (
			typeof v === 'string' &&
			v.trim() === '' &&
			!(schema.required ?? []).includes(k) &&
			props[k].type === 'string' &&
			!props[k].enum
		) {
			continue;
		}
		const r = checkValue(k, v, props[k]);
		if (!r.ok) return r;
		args[k] = r.value;
	}
	for (const req of schema.required ?? []) {
		if (!(req in args)) return { ok: false, message: `Missing required argument '${req}'.` };
	}
	return { ok: true, args };
}
