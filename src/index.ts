/**
 * ManaMurah MCP Server — Cloudflare Workers
 *
 * A remote MCP (Model Context Protocol) server that exposes 15
 * strongly-typed, read-only tools for Malaysian consumer price data
 * (KPDN PriceCatcher weekly + FAMA daily).
 *
 * Architecture: this Worker is a thin JSON-RPC shim over the
 * https://manamurah.com/api/v2/mcp/* surface. No backing database;
 * upstream handles caching. The Worker adds:
 *   - MCP JSON-RPC protocol framing, Origin + MCP-Protocol-Version checks
 *   - argument validation against each tool's inputSchema (only declared
 *     arguments are forwarded upstream)
 *   - per-caller + global rate limits on tools/call (Workers Rate Limiting)
 *   - upstream failures mapped to isError tool results (see upstream.ts)
 *   - CORS for browser-based clients
 *
 * Data: data.gov.my PriceCatcher — a few thousand premises and several hundred items each week,
 * collected daily and published as weekly averages. 100% public
 * government data.
 */

// ---------------------------------------------------------------------
// MCP JSON-RPC types
// ---------------------------------------------------------------------

interface ToolAnnotations {
	readOnlyHint: boolean;
	destructiveHint: boolean;
	idempotentHint: boolean;
	openWorldHint: boolean;
}

interface MCPTool {
	name: string;
	title: string;
	description: string;
	annotations: ToolAnnotations;
	inputSchema: {
		type: 'object';
		properties: Record<string, JSONSchemaProp>;
		required?: string[];
		anyOf?: { required: string[] }[];
		additionalProperties?: boolean;
	};
}

interface JSONSchemaProp {
	type?: string;
	description?: string;
	enum?: readonly (string | number)[];
	minimum?: number;
	maximum?: number;
	minLength?: number;
	maxLength?: number;
	pattern?: string;
	items?: JSONSchemaProp;
	minItems?: number;
	maxItems?: number;
	examples?: unknown[];
}

interface MCPRequest {
	jsonrpc: '2.0';
	id: number | string | null;
	method: string;
	params?: Record<string, unknown>;
}

interface MCPResponse {
	jsonrpc: '2.0';
	id: number | string | null;
	result?: unknown;
	error?: { code: number; message: string; data?: unknown };
}

import { CHANGELOG_MARKDOWN } from './changelog.js';
import { recordMcp, type CallMeta, type McpTelemetryPoint } from './analytics.js';
import { RESOURCES, listResources, readResource } from './resources.js';
import { PROMPTS, listPrompts, getPrompt, resolveCompleter } from './prompts.js';
import type { CompletionRef, CompletionContext } from './mcp-types.js';
import {
	callUpstream,
	callerHash,
	ipBucket,
	toolError,
	readCapped,
	MAX_REQUEST_BYTES,
	type ToolResult,
} from './upstream.js';
import { validateArgs, looseEnum } from './validate.js';
import { CHAINS, CATEGORIES, DISTRICTS } from './generated/catalogue.js';

/**
 * How the manifests describe the tools/call limits. The rate-limit bindings
 * are approximate and count per Cloudflare location, so the numbers are
 * stated as "about", never as caps.
 */
const RATE_LIMIT_TEXT =
	'tools/call: about 30 per 10 s per caller and about 300 per minute per address ' +
	'(an IPv6 /64 counts as one address), counted per Cloudflare location, plus an ' +
	'overall limit; limits are approximate';

// ---------------------------------------------------------------------
// Server identity — single source of truth for serverInfo.version,
// the version field on GET /, and what registries display. Bump
// per the policy embedded in the root response (see ROOT_VERSIONING).
// ---------------------------------------------------------------------

const SERVER_NAME = 'manamurah';                  // MCP serverInfo.name
const SERVER_PACKAGE_NAME = 'manamurah-mcp-server'; // human-facing
const SERVER_VERSION = '2.16.0';
const PROTOCOL_VERSION = '2025-06-18';                         // server's preferred/latest
const SUPPORTED_PROTOCOL_VERSIONS = ['2025-06-18', '2024-11-05'] as const;

// Values accepted in the MCP-Protocol-Version HTTP header. 2025-03-26 is
// what the spec says to assume when the header is absent, and its wire
// behaviour is identical here except that batches are refused, so it is
// accepted in the header but never negotiated or advertised. Anything else
// present → 400 (spec MUST).
const ACCEPTED_PROTOCOL_HEADERS: ReadonlySet<string> = new Set([
	...SUPPORTED_PROTOCOL_VERSIONS,
	'2025-03-26',
]);

// Published MCP protocol revisions (spec dates). A refused MCP-Protocol-Version
// reaches telemetry only as one of these, or as a class (protocolClass).
const KNOWN_PROTOCOL_REVISIONS: readonly string[] = [
	'2024-11-05',
	'2025-03-26',
	'2025-06-18',
	'2025-11-25',
	'2026-07-28',
];

/**
 * Telemetry value for a refused MCP-Protocol-Version: the value itself when it
 * is a known revision, else a class from a fixed list (newer-date, older-date,
 * other-date, empty, invalid). Caller text never reaches telemetry.
 */
function protocolClass(header: string): string {
	if (KNOWN_PROTOCOL_REVISIONS.includes(header)) return header;
	if (header.trim() === '') return 'empty';
	if (!/^\d{4}-\d{2}-\d{2}$/.test(header)) return 'invalid';
	if (header > KNOWN_PROTOCOL_REVISIONS[KNOWN_PROTOCOL_REVISIONS.length - 1]) return 'newer-date';
	if (header < KNOWN_PROTOCOL_REVISIONS[0]) return 'older-date';
	return 'other-date';
}

function negotiateProtocol(requested: unknown): string {
	return typeof requested === 'string' &&
		(SUPPORTED_PROTOCOL_VERSIONS as readonly string[]).includes(requested)
		? requested
		: PROTOCOL_VERSION;
}

const ROOT_VERSIONING = {
	scheme: 'semver',
	current: SERVER_VERSION,
	policy: {
		major:
			'Breaking: tool removed, required input added, output shape change, enum value removed.',
		minor:
			'Additive: new tool, new optional input field, new output field, broader enum.',
		patch: 'Bug fixes, performance, response stability — no schema change.',
	},
	deprecation_window_days: 90,
	changelog: '/changelog',
} as const;

/** Native CF Workers Rate Limiting binding (GA). Minimal structural type. */
interface RateLimitBinding {
	limit(options: { key: string }): Promise<{ success: boolean }>;
}

interface Env {
	/** Base URL for the proxy surface. Default: https://manamurah.com */
	MANAMURAH_API_BASE?: string;
	/** Analytics Engine dataset (manamurah_mcp) for usage telemetry. */
	WAE?: AnalyticsEngineDataset;
	/** Rate limiter scoped to completion/complete (optional — absent in tests/dev). */
	COMPLETION_RL?: RateLimitBinding;
	/** tools/call limiter per caller hash (optional — absent in tests/dev). */
	TOOL_CALLER_RL?: RateLimitBinding;
	/** tools/call limiter per edge IP alone, so rotating Mcp-Session-Id cannot multiply a caller's allowance (optional). */
	TOOL_IP_RL?: RateLimitBinding;
	/** tools/call limiter, one global key per colo (optional). */
	TOOL_GLOBAL_RL?: RateLimitBinding;
	/** Shared secret for the manamurah.com MCP-trusted lane (wrangler secret). Unset = inert. */
	MCP_UPSTREAM_KEY?: string;
}

// ---------------------------------------------------------------------
// Shared JSON Schema fragments
// ---------------------------------------------------------------------

const CHAIN_TYPES = [
	'HYPERMARKET',
	'SUPERMARKET',
	'MINIMART',
	'SUNDRY',
	'CONVENIENCE',
	'WET_MARKET',
	'BORONG',
	'RESTAURANT',
	'FOODCOURT',
] as const;

const SCOPES = [
	'national',
	'state',
	'district',
	'chain',
	'urbanisation',
	'region',
	'chain_group',
] as const;
const MONTHS_WINDOW = [1, 3, 6, 12] as const;

const STATES_HINT =
	"Malaysian state or federal territory, e.g. 'Selangor', 'W.P. Kuala Lumpur', 'Pulau Pinang'. Letter case and outer spaces are ignored; otherwise spell it as shown ('W.P. Kuala Lumpur', not 'Kuala Lumpur' or 'negeri_sembilan').";

const CATEGORY_HINT =
	"Optional item_category filter, e.g. 'BERAS', 'BAHAN LAUT', 'SAYUR-SAYURAN'. Letter case is ignored.";
// Price rows gained `unit` in 2.15.1 (pack size from the item record).
const UNIT_NOTE =
	"Each item row carries unit, the pack size its price is for (e.g. '1kg', '500 g'), or null when the item record has none.";
const UNIT_NOTE_ONE_ITEM =
	"The response carries unit, the pack size the prices are for (e.g. '1kg', '500 g'), or null when the item record has none.";

// FAMA-specific enums. The catalogue is independent of KPDN/PriceCatcher —
// items carry FAMA's own item ids and three price levels are tracked daily
// and independently.
const FAMA_LEVELS = ['RUNCIT', 'BORONG', 'LADANG'] as const;
const FAMA_GRAINS_FULL = ['national', 'state', 'daerah'] as const;
const FAMA_GRAINS_NO_DAERAH = ['national', 'state'] as const;

// ---------------------------------------------------------------------
// Tool catalogue — mirrors the Python reference server's models
// ---------------------------------------------------------------------

type ToolDef = Omit<MCPTool, 'title' | 'annotations'>;

const TOOL_DEFS: ToolDef[] = [
	{
		name: 'search_items',
		description:
			'Search the Malaysian PriceCatcher item catalogue by name in any language (Malay/English/Chinese/Tamil). Use this FIRST when the user mentions a food item by name to resolve it to the item_code the PriceCatcher tools take (FAMA tools use their own item_id). Returns up to 20 matches with translations. Do not use for prices — chain to find_cheapest or price_history next. The `manamurah://catalogue/items` resource lists items as of the catalogue build week; newer items appear only in search_items.',
		inputSchema: {
			type: 'object',
			properties: {
				query: {
					type: 'string',
					minLength: 1,
					maxLength: 64,
					description:
						"Search text in any supported language. Examples: 'watermelon', 'tembikai', 'ayam', '鸡肉'.",
				},
				category: {
					type: 'string',
					maxLength: 64,
					description:
						"Optional item_category filter. Examples: 'BUAH-BUAHAN' (fruits), 'SAYUR-SAYURAN' (vegetables), 'DAGING' (meat), 'BAHAN LAUT' (seafood). Letter case is ignored.",
				},
			},
			required: ['query'],
			additionalProperties: false,
		},
	},
	{
		name: 'find_cheapest',
		description:
			"Return up to 10 premises with the lowest price in the latest published week, cheapest first. Anchor EITHER on a numeric item_code (one SKU — call search_items first to resolve a name) OR on a category name (e.g. 'BERAS' for rice, 'AYAM' for chicken) to search across every SKU in that category and return each store's single cheapest one — use category when the user names a staple ('rice', 'chicken') rather than a specific product. For 'cheapest near me / near <place>', pass latitude+longitude (geocode the place yourself; don't ask for coordinates) with an optional radius_km. PriceCatcher samples only a few SKUs per store each week, so a narrow geo/chain/SKU filter is often empty — when that happens the query AUTO-WIDENS (drops chain, expands the radius, then falls back to district/state/national) and reports how far in `widened`+`widen_note`: surface that caveat instead of claiming a store has no stock. " +
			UNIT_NOTE +
			' In category mode the rows can be different SKUs with different units; in item mode unit is also given at the top level.',
		inputSchema: {
			type: 'object',
			properties: {
				item_code: {
					type: 'integer',
					minimum: 1,
					description: 'Numeric item ID from search_items. Omit when using category.',
				},
				category: {
					type: 'string',
					maxLength: 64,
					description:
						"item_category name to search across all its SKUs (e.g. 'BERAS', 'AYAM'); letter case is ignored. Returns each store's single cheapest SKU. Use instead of item_code for staple categories.",
				},
				latitude: {
					type: 'number',
					minimum: 0,
					maximum: 8,
					description:
						"With longitude, restrict to stores near this coordinate. Geocode a named place (e.g. 'Kota Kemuning') yourself; do not ask the user for coordinates.",
				},
				longitude: { type: 'number', minimum: 99, maximum: 120 },
				radius_km: {
					type: 'number',
					minimum: 0.1,
					maximum: 50,
					description: 'Search radius in km (default 5). Auto-widens if nothing is found nearby.',
				},
				state: { type: 'string', maxLength: 64, description: STATES_HINT },
				district: {
					type: 'string',
					maxLength: 64,
					description: "District name, e.g. 'Petaling', 'Klang', 'Kota Bharu'. Case and spacing are corrected for districts in the catalogue.",
				},
				chain: {
					type: 'string',
					maxLength: 64,
					description: "Chain name — e.g. 'AEON', 'MYDIN', 'LOTUS'. Matched case-insensitively against the bundled chain list.",
				},
				chain_type: {
					type: 'string',
					enum: CHAIN_TYPES,
					description: 'Filter by chain category.',
				},
			},
			// NOTE: the "item_code OR category" constraint is enforced in the
			// tool-call handler, NOT as a top-level `anyOf` here. The Anthropic
			// Messages API rejects top-level anyOf/oneOf/allOf in a tool
			// input_schema ("does not support oneOf, allOf, or anyOf at the top
			// level"), which 400s the entire request and takes down any client
			// that sends this tool (it broke every client session that sent it). Keep
			// both fields optional in the schema; validate in code.
			additionalProperties: false,
		},
	},
	{
		name: 'price_history',
		description:
			"Get weekly price trend for one item at a rollup scope (national / state / district / chain / urbanisation / region / chain_group). Oldest-first time series, up to 52 weeks. Use for questions like 'how has X trended over 3 months'. scope='region' compares peninsular vs East Malaysia ('semenanjung' vs 'borneo') — useful for headline averages that aren't peninsular-weighted like 'national'. scope='chain_group' rolls premises up by storefront type (slug values: 'supermarket', 'kedai-runcit', 'pasar') and is monthly-only — the upstream API only has chain_group rollups in the monthly index, so weekly history is not available.",
		inputSchema: {
			type: 'object',
			properties: {
				item_code: { type: 'integer', minimum: 1 },
				scope: {
					type: 'string',
					enum: SCOPES,
					description: "Rollup scope. Non-'national' scopes require scope_value.",
				},
				scope_value: {
					type: 'string',
					maxLength: 64,
					description:
						"Required when scope != 'national'. State name for scope='state', chain name for 'chain', 'URBAN'/'SUBURBAN'/'RURAL' for 'urbanisation', 'semenanjung'/'borneo' for 'region', 'supermarket'/'kedai-runcit'/'pasar' for 'chain_group' (note hyphen in 'kedai-runcit').",
				},
				weeks: {
					type: 'integer',
					minimum: 1,
					maximum: 52,
					description: 'How many weeks of history to return (1-52, default 26).',
				},
			},
			required: ['item_code'],
			additionalProperties: false,
		},
	},
	{
		name: 'nearby_premises',
		description:
			"Find premises within a geographic radius of a coordinate. Up to 25 premises sorted by distance. Use when the user gives a location or asks 'shops near me'.",
		inputSchema: {
			type: 'object',
			properties: {
				latitude: {
					type: 'number',
					minimum: 0,
					maximum: 8,
					description: 'Latitude in degrees. Malaysia bbox is roughly 0.85–7.5.',
				},
				longitude: {
					type: 'number',
					minimum: 99,
					maximum: 120,
					description: 'Longitude in degrees. Malaysia bbox is roughly 99.5–119.5.',
				},
				radius_km: {
					type: 'number',
					minimum: 0.1,
					maximum: 50,
					description: 'Search radius in km (default 5).',
				},
				chain_type: { type: 'string', enum: CHAIN_TYPES },
				chain: { type: 'string', maxLength: 64 },
			},
			required: ['latitude', 'longitude'],
			additionalProperties: false,
		},
	},
	{
		name: 'compare_prices',
		description:
			"Compare one item's latest published weekly price across national / state / district / chain / urbanisation dimensions in a single call. Use for 'is this a good price' or 'how does X compare across states'. Resolve the item with search_items first. " +
			UNIT_NOTE_ONE_ITEM,
		inputSchema: {
			type: 'object',
			properties: {
				item_code: { type: 'integer', minimum: 1 },
				weekdate: {
					type: 'string',
					pattern: '^\\d{4}-\\d{2}-\\d{2}$',
					description:
						"Optional ISO-8601 week starting Monday, e.g. '2026-04-20'. Defaults to latest available.",
				},
			},
			required: ['item_code'],
			additionalProperties: false,
		},
	},
	{
		name: 'list_chains',
		description:
			'Enumerate known retail chains with premise counts and geographic spread. Up to 50 chains sorted by premise count. Use to discover valid chain names before filtering find_cheapest or nearby_premises. The whole active chain set is also available as the `manamurah://catalogue/chains` resource.',
		inputSchema: {
			type: 'object',
			properties: {
				query: {
					type: 'string',
					maxLength: 64,
					description: 'Substring match on chain name (case-insensitive).',
				},
				chain_type: { type: 'string', enum: CHAIN_TYPES },
				state: { type: 'string', maxLength: 64, description: STATES_HINT },
			},
			additionalProperties: false,
		},
	},
	{
		name: 'price_change',
		description:
			"Compare one item's latest published week to its price 1/3/6/12 months ago at any rollup scope (national / state / district / chain / urbanisation / region / chain_group). Returns current_week, comparison_week, absolute_change, pct_change, and direction (up/down/stable). Use for 'how much has X changed' questions. scope='chain_group' rolls premises up by storefront type — slug values 'supermarket', 'kedai-runcit', 'pasar' — and resolves on the monthly index (no period flag needed). " +
			UNIT_NOTE_ONE_ITEM,
		inputSchema: {
			type: 'object',
			properties: {
				item_code: { type: 'integer', minimum: 1 },
				months: {
					type: 'integer',
					enum: MONTHS_WINDOW,
					description: 'Comparison window. One of 1, 3, 6, 12.',
				},
				scope: { type: 'string', enum: SCOPES },
				scope_value: { type: 'string', maxLength: 64 },
			},
			required: ['item_code'],
			additionalProperties: false,
		},
	},
	{
		name: 'top_movers',
		description:
			"The items that moved most in price in the latest published week vs the week before (or month vs prev month with period='monthly'). Returns top N risers and fallers sorted by absolute percentage change. Use for 'what went up/down recently' or 'biggest price changes'. The scope filters (state / region / chain_group) are mutually exclusive — pass at most one. chain_group requires period='monthly' (storefront-type rollups only exist in the monthly index). " +
			UNIT_NOTE,
		inputSchema: {
			type: 'object',
			properties: {
				category: {
					type: 'string',
					maxLength: 64,
					description: CATEGORY_HINT,
				},
				state: {
					type: 'string',
					maxLength: 64,
					description:
						'When set, movements are computed on the state rollup. Mutually exclusive with region and chain_group.',
				},
				region: {
					type: 'string',
					enum: ['semenanjung', 'borneo'],
					description:
						"When set, movements are computed on the region rollup ('semenanjung' = peninsular, 'borneo' = Sabah/Sarawak/Labuan). Mutually exclusive with state and chain_group.",
				},
				chain_group: {
					type: 'string',
					enum: ['supermarket', 'kedai-runcit', 'pasar'],
					description:
						"When set, movements are computed on the chain_group (storefront-type) rollup. Slug values: 'supermarket', 'kedai-runcit' (note hyphen), 'pasar'. Monthly-only — must be paired with period='monthly'. Mutually exclusive with state and region.",
				},
				period: {
					type: 'string',
					enum: ['weekly', 'monthly'],
					description:
						"Comparison grain. 'weekly' (default) = WoW; 'monthly' = MoM and surfaces yoy_pct per row. Required to be 'monthly' when chain_group is set.",
				},
				limit: { type: 'integer', minimum: 1, maximum: 20 },
			},
			additionalProperties: false,
		},
	},
	{
		name: 'category_trends',
		description:
			"Summarise price movement per item_category over 1/3/6/12 months at any rollup scope (national / state / district / chain / urbanisation / region / chain_group). Groups items by category, returns avg_pct_change + top riser + top faller per category. Use for 'which categories went up' or 'food inflation by category'. scope='chain_group' rolls premises up by storefront type — slug values 'supermarket', 'kedai-runcit', 'pasar' — and resolves on the monthly index.",
		inputSchema: {
			type: 'object',
			properties: {
				months: { type: 'integer', enum: MONTHS_WINDOW },
				scope: { type: 'string', enum: SCOPES },
				scope_value: { type: 'string', maxLength: 64 },
			},
			additionalProperties: false,
		},
	},
	{
		name: 'basket_watch',
		description:
			"Track total cost for a 1–20 item basket over 1/3/6/12 months at any rollup scope (national / state / district / chain / urbanisation / region / chain_group). Returns current_total, comparison_total, pct_change, and per-item breakdown. Items missing from either week are listed as missing_items and excluded from totals (no silent zero-fill). scope='chain_group' rolls premises up by storefront type — slug values 'supermarket', 'kedai-runcit', 'pasar' — and resolves on the monthly index. " +
			UNIT_NOTE,
		inputSchema: {
			type: 'object',
			properties: {
				item_codes: {
					type: 'array',
					items: { type: 'integer', minimum: 1 },
					minItems: 1,
					maxItems: 20,
					description: 'List of 1–20 item_codes from search_items.',
				},
				months: { type: 'integer', enum: MONTHS_WINDOW },
				scope: { type: 'string', enum: SCOPES },
				scope_value: { type: 'string', maxLength: 64 },
			},
			required: ['item_codes'],
			additionalProperties: false,
		},
	},
	{
		name: 'chain_mom_movers',
		description:
			"Find the biggest month-over-month price movers within a chain (or across all chains). Returns top risers and fallers with MoM and YoY per row, plus the premise_count backing each average. Use for 'what's up at AEON this month', 'biggest monthly movers at MYDIN', or 'which DAGING items rose most across hypermarkets'. For week-over-week use top_movers (period='weekly'); for one item's full history use price_history. " +
			UNIT_NOTE,
		inputSchema: {
			type: 'object',
			properties: {
				chain: {
					type: 'string',
					maxLength: 64,
					description:
						"Restrict to one chain — e.g. 'AEON', 'MYDIN', 'LOTUS'. Omit to rank movers across all chains; each row then carries its own chain field.",
				},
				chain_type: {
					type: 'string',
					enum: CHAIN_TYPES,
					description:
						"Restrict to one chain category. Combine with category to ask 'which DAGING items moved most across hypermarkets this month'.",
				},
				category: {
					type: 'string',
					maxLength: 64,
					description: CATEGORY_HINT,
				},
				limit: { type: 'integer', minimum: 1, maximum: 20 },
				min_premises: {
					type: 'integer',
					minimum: 1,
					description:
						'Minimum reporting premises per chain-item bucket to include (noise gate). Default 3.',
				},
			},
			additionalProperties: false,
		},
	},
	{
		name: 'region_gap',
		description:
			"Rank items by Semenanjung vs Borneo regional price gap. Returns top N items where Borneo is pricier (positive gap) and top N where Semenanjung is pricier (negative gap), in one round-trip. Built on the region monthly/weekly rollup. Use for surfacing regional disparities ('what items are notably more expensive in Borneo this month?') without double-querying scope='region' and diffing client-side. Tunable: `category` filter, `period` (monthly default), `limit`, `min_pct` to ignore parity-grade gaps. " +
			UNIT_NOTE,
		inputSchema: {
			type: 'object',
			properties: {
				category: {
					type: 'string',
					maxLength: 64,
					description:
						"Optional item_category filter. Examples: 'BUAH-BUAHAN', 'SAYUR-SAYURAN', 'DAGING', 'BAHAN LAUT'. Letter case is ignored.",
				},
				period: {
					type: 'string',
					enum: ['weekly', 'monthly'],
					description:
						"Rollup grain. 'monthly' (default) resolves on the latest available month; 'weekly' on the latest ISO Monday week.",
				},
				weekdate: {
					type: 'string',
					pattern: '^\\d{4}-\\d{2}-\\d{2}$',
					description:
						"Weekly mode only. ISO Monday in YYYY-MM-DD form, e.g. '2026-04-20'. Defaults to latest available when omitted.",
				},
				month: {
					type: 'string',
					pattern: '^\\d{4}-\\d{2}$',
					description:
						"Monthly mode only. YYYY-MM, e.g. '2026-04'. Defaults to latest available when omitted.",
				},
				limit: {
					type: 'integer',
					minimum: 1,
					maximum: 20,
					description:
						'Items per direction (default 10). Returns up to `limit` borneo_pricier rows and up to `limit` semenanjung_pricier rows.',
				},
				min_pct: {
					type: 'number',
					minimum: 0,
					description:
						'Minimum |gap_pct| (in percent) for an item to qualify. Default 1.0 — items within ±1% are treated as parity and excluded.',
				},
			},
			additionalProperties: false,
		},
	},
	// --- FAMA daily prices (independent catalogue from PriceCatcher) ---
	// Backed by the manamurah_fama_prices_daily ES index, populated daily
	// at 10:00 from FAMA's "Panduan Harga Harian" Power BI report. Three
	// price levels (RUNCIT/BORONG/LADANG) tracked independently — the
	// three-tier view is the analytical edge over weekly KPDN.
	{
		name: 'fama_price_history',
		description:
			"Daily FAMA price time series for one item at a chosen price level (RUNCIT retail / BORONG wholesale / LADANG farm-gate) and geographic grain. FAMA is a separate catalogue from PriceCatcher — item_id here is FAMA's own item id, a whole number of 1 or more (not KPDN item_code). Common items: 13=AYAM PROSES STANDARD, 22=AYAM HIDUP, 46=TELUR AYAM, 31=TIMUN HIJAU, 10=KACANG PANJANG HIJAU, 44=BAYAM. Returns up to 90 days oldest-first; recent days can be missing or only partly reported, and missing days are listed in missing_dates rather than zero-filled. Graded items (46=TELUR AYAM, grades A/B/C) report one row per grade per day, and not every grade every day: each series point is the mean of the grades reported that day and names them in gred ('A/B/C', or 'B' alone), and series_by_grade holds one like-for-like series per grade. Use series_by_grade, not series, for a change over time; warnings names the days whose grade sample differed. Ungraded items carry gred 'F.A.Q' and series_by_grade null. Do not use for KPDN items (use price_history) or for value-chain spread (use fama_margin).",
		inputSchema: {
			type: 'object',
			properties: {
				item_id: {
					type: 'integer',
					minimum: 1,
					description: "FAMA item.id, a whole number of 1 or more. Not the PriceCatcher item_code.",
				},
				level: {
					type: 'string',
					enum: FAMA_LEVELS,
					description:
						"Price level: RUNCIT (retail), BORONG (wholesale), or LADANG (farm-gate).",
				},
				grain: {
					type: 'string',
					enum: FAMA_GRAINS_FULL,
					description:
						"Geographic rollup. 'national' (default) for a single aggregate per day; 'state' for one of 16 states; 'daerah' for a specific district (sparse coverage).",
				},
				state_slug: {
					type: 'string',
					maxLength: 32,
					description:
						"Required when grain='state' or 'daerah'. Lowercase FAMA state slug (e.g. 'johor', 'selangor', 'pulau-pinang').",
				},
				daerah_slug: {
					type: 'string',
					maxLength: 64,
					description:
						"Required when grain='daerah'. Lowercase FAMA daerah slug scoped within the chosen state (e.g. 'johor-bahru').",
				},
				days: {
					type: 'integer',
					minimum: 1,
					maximum: 90,
					description:
						'Trailing window in days (1-90, default 30).',
				},
			},
			required: ['item_id', 'level'],
			additionalProperties: false,
		},
	},
	{
		name: 'fama_margin',
		description:
			"Pivot FAMA's three price levels for one item into per-day rows with all three prices side-by-side and the inter-leg markup percentages already computed (ladang_to_borong_pct, borong_to_runcit_pct, ladang_to_runcit_pct). The unique value FAMA enables over weekly KPDN — answering 'where in the value chain did the price move?'. Spread fields are null on days a leg is missing; the coverage block (ladang_days/borong_days/runcit_days/full_chain_days) tells you how reliable the analysis is — a near-zero full_chain_days means the item lacks farm-gate coverage. Graded items (eggs): each day's three prices are means over the grades every reported level shares, named in gred, so a spread is a margin and not a grade gap; grades_matched=false means the levels shared no grade that day, and its spreads are null. grain='daerah' is intentionally unsupported because LADANG/BORONG coverage at daerah grain is too sparse. Use fama_price_history if you only need one level.",
		inputSchema: {
			type: 'object',
			properties: {
				item_id: {
					type: 'integer',
					minimum: 1,
					description: "FAMA item.id, a whole number of 1 or more. Items with all-three-level coverage include 22=AYAM HIDUP, 13=AYAM PROSES STANDARD, 46=TELUR AYAM, and the leafy vegetables.",
				},
				grain: {
					type: 'string',
					enum: FAMA_GRAINS_NO_DAERAH,
					description: "Geographic rollup. 'national' (default) or 'state'.",
				},
				state_slug: {
					type: 'string',
					maxLength: 32,
					description: "Required when grain='state'. Lowercase FAMA state slug.",
				},
				days: {
					type: 'integer',
					minimum: 1,
					maximum: 90,
					description: 'Trailing window in days (1-90, default 14).',
				},
			},
			required: ['item_id'],
			additionalProperties: false,
		},
	},
	{
		name: 'fama_top_movers',
		description:
			"Daily-cadence movers per FAMA price level — daily counterpart to top_movers, separable by level so callers can ask 'what jumped at the farm-gate' (level='LADANG') distinctly from 'what jumped at retail' (level='RUNCIT'). The comparison is anchored on the latest available date in the index (which can be today, with only some states reported so far), not on today; days_actual echoes the realised gap. Items lacking either anchor or comparison observation are excluded — no zero-fill. Graded items (eggs) are compared like for like: both prices are means of the grades reported on both dates, named in gred. At grain='national' each row carries states_current and states_comparison, the number of states FAMA published a price for on each date (0 when it publishes only the national figure for that item). FAMA's national figure averages whichever markets reported, so part of a move can be a change of sample rather than of price. Each national row's comparable is true when at least 5 states reported on both dates, the rule manamurah.com uses before it quotes a national move; false otherwise; null when the state counts are unknown. At grain='national', quote only rows with comparable: true, and read a states_current well below states_comparison as a day still being reported; at grain='state' comparable is null and does not apply. A warning line counts the returned rows that are not comparable. A row's page is https://manamurah.com/fama/<item_slug>-<item_id>. LADANG coverage is the patchiest — expect shorter lists at level='LADANG' even with min_pct lowered. grain='daerah' is unsupported (sparse coverage).",
		inputSchema: {
			type: 'object',
			properties: {
				level: {
					type: 'string',
					enum: FAMA_LEVELS,
					description:
						"Price level to rank. RUNCIT and BORONG have the densest coverage; LADANG is usable but may return shorter lists.",
				},
				grain: {
					type: 'string',
					enum: FAMA_GRAINS_NO_DAERAH,
					description: "'national' (default) or 'state'.",
				},
				state_slug: {
					type: 'string',
					maxLength: 32,
					description: "Required when grain='state'.",
				},
				days: {
					type: 'integer',
					minimum: 1,
					maximum: 30,
					description:
						'Lookback distance from the anchor date (1-30, default 7). Anchor is the latest available index date, not today.',
				},
				limit: {
					type: 'integer',
					minimum: 1,
					maximum: 25,
					description: 'How many items per direction (1-25, default 10).',
				},
				min_pct: {
					type: 'number',
					minimum: 0,
					description:
						'Minimum |pct_change| required for an item to qualify (default 1.0). Raise to filter to headline-grade moves only.',
				},
			},
			required: ['level'],
			additionalProperties: false,
		},
	},
];

// Human titles (shown by clients and the connector directory).
const TOOL_TITLES: Record<string, string> = {
	search_items: 'Search items',
	find_cheapest: 'Find cheapest shops',
	price_history: 'Weekly price history',
	nearby_premises: 'Nearby shops',
	compare_prices: 'Compare prices by area',
	list_chains: 'List retail chains',
	price_change: 'Price change over time',
	top_movers: 'Top price movers',
	category_trends: 'Category price trends',
	basket_watch: 'Basket cost tracker',
	chain_mom_movers: 'Chain monthly movers',
	region_gap: 'Peninsular vs Borneo price gap',
	fama_price_history: 'FAMA daily price history',
	fama_margin: 'FAMA farm-to-retail margin',
	fama_top_movers: 'FAMA daily price movers',
};

// Every tool is a read-only lookup against an external, changing dataset.
const READ_ONLY_ANNOTATIONS: ToolAnnotations = {
	readOnlyHint: true,
	destructiveHint: false,
	idempotentHint: true,
	openWorldHint: true,
};

// Data notes appended to every description: currency, cadence, coverage.
const PRICECATCHER_NOTE =
	' Malaysia only. Prices are in RM (Malaysian ringgit). PriceCatcher figures are weekly averages, published about one week after the week ends.';
const FAMA_NOTE =
	' Malaysia only. Prices are in RM (Malaysian ringgit). FAMA figures are daily; the newest date can be today, with only some markets reported so far.';
const CATALOGUE_NOTE = ' Malaysia only (KPDN PriceCatcher catalogue).';
const NO_PRICE_TOOLS = new Set(['search_items', 'list_chains', 'nearby_premises']);

function dataNote(name: string): string {
	if (name.startsWith('fama_')) return FAMA_NOTE;
	return NO_PRICE_TOOLS.has(name) ? CATALOGUE_NOTE : PRICECATCHER_NOTE;
}

const TOOLS: MCPTool[] = TOOL_DEFS.map((t) => ({
	name: t.name,
	title: TOOL_TITLES[t.name] ?? t.name,
	description: t.description + dataNote(t.name),
	inputSchema: t.inputSchema,
	annotations: READ_ONLY_ANNOTATIONS,
}));

const TOOL_BY_NAME: Map<string, MCPTool> = new Map(TOOLS.map((t) => [t.name, t]));

// ---------------------------------------------------------------------
// Chain / category canonicalisation. Upstream matches these exactly, so
// "Lotus's" or "bahan laut" would silently return nothing. Compare on a
// loose key (upper case, a trailing 'S and apostrophes, hyphens and spaces removed)
// and substitute only on a UNIQUE catalogue match; anything else passes
// through unchanged, so a name missing from the bundled catalogue (built
// 2026-05-23) is never refused.
// ---------------------------------------------------------------------

function nameKey(s: string): string {
	return s.toUpperCase().trim().replace(/['’`]S\b/g, '').replace(/['’`\s-]+/g, '');
}

function nameIndex(
	names: readonly string[],
	key: (s: string) => string = nameKey
): { exact: Set<string>; byKey: Map<string, Set<string>> } {
	const byKey = new Map<string, Set<string>>();
	for (const n of names) {
		const k = key(n);
		const set = byKey.get(k) ?? new Set<string>();
		set.add(n);
		byKey.set(k, set);
	}
	return { exact: new Set(names), byKey };
}

/** District names ignore case, spaces and underscores. */
const districtKey = (s: string): string => s.toUpperCase().replace(/[\s_]+/g, '');

const CHAIN_NAMES = nameIndex(CHAINS.map((c) => c.chain));
const CATEGORY_NAMES = nameIndex(CATEGORIES.map((c) => c.category));
const DISTRICT_NAMES = nameIndex(DISTRICTS.map((d) => d.district), districtKey);

function canonicalName(
	value: unknown,
	names: ReturnType<typeof nameIndex>,
	key: (s: string) => string = nameKey
): unknown {
	if (typeof value !== 'string' || names.exact.has(value)) return value;
	const hits = names.byKey.get(key(value));
	return hits && hits.size === 1 ? [...hits][0] : value;
}

/**
 * The site refuses a non-national scope without scope_value, and a FAMA
 * grain of 'state' or 'daerah' without its slugs. Returns the message for
 * the first missing value, or null.
 */
function missingConditionalArg(args: Record<string, unknown>): string | null {
	const blank = (v: unknown): boolean => v == null || v === '';
	if (typeof args.scope === 'string' && args.scope !== 'national' && blank(args.scope_value)) {
		return `scope_value required when scope='${args.scope}'.`;
	}
	if ((args.grain === 'state' || args.grain === 'daerah') && blank(args.state_slug)) {
		return `state_slug required when grain='${args.grain}'.`;
	}
	if (args.grain === 'daerah' && blank(args.daerah_slug)) {
		return "daerah_slug required when grain='daerah'.";
	}
	return null;
}

// ---------------------------------------------------------------------
// MCP handlers
// ---------------------------------------------------------------------

const SERVER_INSTRUCTIONS =
	'Malaysian grocery and household prices in RM, from KPDN PriceCatcher (weekly averages) and FAMA (daily). ' +
	'Resolve an item name to its item_code with search_items before calling a PriceCatcher price tool; FAMA tools take their own item_id, not an item_code. ' +
	'Chain and category names follow the catalogue resources and list_chains; known chain, category and district names match regardless of case. ' +
	'Quote the weekdate or date each tool returns and, where a row carries premise_count, the number of premises behind the figure. ' +
	'When find_cheapest returns widened: true, report its widen_note.';

function handleInitialize(request: MCPRequest): MCPResponse {
	const requested = (request.params as { protocolVersion?: unknown } | undefined)?.protocolVersion;
	return {
		jsonrpc: '2.0',
		id: request.id,
		result: {
			protocolVersion: negotiateProtocol(requested),
			capabilities: {
				tools: {},
				prompts: { listChanged: false },
				resources: { listChanged: false },
				completions: {},
			},
			serverInfo: { name: SERVER_NAME, version: SERVER_VERSION },
			instructions: SERVER_INSTRUCTIONS,
		},
	};
}

function handleToolsList(request: MCPRequest): MCPResponse {
	return { jsonrpc: '2.0', id: request.id, result: { tools: TOOLS } };
}

function handleResourcesRead(request: MCPRequest, meta?: CallMeta): MCPResponse {
	const params = (request.params ?? {}) as { uri?: string };
	const uri = params.uri;
	if (typeof uri !== 'string' || uri.length === 0) {
		return {
			jsonrpc: '2.0',
			id: request.id,
			error: {
				code: -32602,
				message: 'Missing resource uri. Call resources/list for the catalogue.',
			},
		};
	}
	const result = readResource(uri);
	if (!result.ok) {
		return {
			jsonrpc: '2.0',
			id: request.id,
			error: { code: result.code, message: result.message },
		};
	}
	if (meta) meta.resource = result.resourceName;
	return { jsonrpc: '2.0', id: request.id, result: { contents: result.contents } };
}

function handlePromptsGet(request: MCPRequest, meta?: CallMeta): MCPResponse {
	const params = (request.params ?? {}) as { name?: unknown; arguments?: unknown };
	if (typeof params.name !== 'string' || params.name.length === 0) {
		return {
			jsonrpc: '2.0',
			id: request.id,
			error: { code: -32602, message: 'Missing prompt name. Call prompts/list for the catalogue.' },
		};
	}
	const rawArgs =
		params.arguments && typeof params.arguments === 'object'
			? (params.arguments as Record<string, unknown>)
			: {};
	const res = getPrompt(params.name, rawArgs);
	if (!res.ok) {
		return { jsonrpc: '2.0', id: request.id, error: { code: res.code, message: res.message } };
	}
	if (meta) meta.prompt = params.name;
	return {
		jsonrpc: '2.0',
		id: request.id,
		result: { description: res.description, messages: res.messages },
	};
}

interface CompleteParams {
	ref: CompletionRef;
	argument: { name: string; value: string };
	context?: unknown; // validated/narrowed by sanitiseContext (presence is optional)
}

function isCompleteParams(p: unknown): p is CompleteParams {
	if (!p || typeof p !== 'object') return false;
	const o = p as Record<string, unknown>;
	const ref = o.ref as Record<string, unknown> | undefined;
	if (!ref || typeof ref !== 'object') return false;
	const okRef =
		(ref.type === 'ref/prompt' && typeof ref.name === 'string') ||
		(ref.type === 'ref/resource' && typeof ref.uri === 'string');
	if (!okRef) return false;
	const arg = o.argument as Record<string, unknown> | undefined;
	return !!arg && typeof arg === 'object' && typeof arg.name === 'string';
}

/**
 * Narrow + sanitise the optional `context.arguments` (protocol 2025-06-18).
 * Returns 'malformed' for a bad SHAPE (→ -32602), `undefined` when absent, or a
 * sanitised context: non-string values dropped, strings clamped to 64 chars,
 * ≤16 entries (deterministic insertion order). Per-value issues never error.
 */
function sanitiseContext(raw: unknown): CompletionContext | undefined | 'malformed' {
	if (raw === undefined || raw === null) return undefined;
	if (typeof raw !== 'object') return 'malformed';
	const args = (raw as Record<string, unknown>).arguments;
	if (!args || typeof args !== 'object') return 'malformed';
	const out: Record<string, string> = {};
	let n = 0;
	for (const [k, v] of Object.entries(args as Record<string, unknown>)) {
		if (typeof v !== 'string') continue;
		if (n++ >= 16) break;
		out[k] = v.slice(0, 64);
	}
	return { arguments: out };
}

function handleCompletion(request: MCPRequest, meta?: CallMeta): MCPResponse {
	const params = request.params;
	if (!isCompleteParams(params)) {
		return {
			jsonrpc: '2.0',
			id: request.id,
			error: { code: -32602, message: 'Invalid completion params: expected { ref, argument }.' },
		};
	}
	const ctx = sanitiseContext(params.context);
	if (ctx === 'malformed') {
		return {
			jsonrpc: '2.0',
			id: request.id,
			error: { code: -32602, message: 'Invalid completion params: malformed context.' },
		};
	}
	const completer = resolveCompleter(params.ref, params.argument.name);
	// Unknown (ref, argument) is a normal empty result, NOT an error (spec §5.2).
	if (!completer) {
		return {
			jsonrpc: '2.0',
			id: request.id,
			result: { completion: { values: [], total: 0, hasMore: false } },
		};
	}
	const value = String(params.argument.value ?? '').slice(0, 64);
	const all = completer(value, ctx);
	const values = all.slice(0, 100);
	if (meta) {
		const refId = params.ref.type === 'ref/prompt' ? params.ref.name : params.ref.uri;
		meta.completionRef = `${params.ref.type === 'ref/prompt' ? 'prompt' : 'resource'}:${refId}#${params.argument.name}`;
		meta.matchCount = all.length;
	}
	return {
		jsonrpc: '2.0',
		id: request.id,
		result: { completion: { values, total: all.length, hasMore: all.length > 100 } },
	};
}

/** Per-request context for tools/call (contract headers + telemetry). */
interface ToolCallContext {
	meta?: CallMeta;
	upstreamKey?: string;
	caller?: string;
	/** Shared (per colo) tier: spent only by calls that passed validation. */
	globalRl?: RateLimitBinding;
}

function toolResult(request: MCPRequest, result: ToolResult): MCPResponse {
	return { jsonrpc: '2.0', id: request.id, result };
}

async function handleToolCall(
	request: MCPRequest,
	baseUrl: string,
	ctx: ToolCallContext = {}
): Promise<MCPResponse> {
	const { meta } = ctx;
	const params = (request.params ?? {}) as { name?: unknown; arguments?: unknown };
	const name = typeof params.name === 'string' ? params.name : undefined;
	const tool = name ? TOOL_BY_NAME.get(name) : undefined;
	if (meta && tool) meta.tool = tool.name;

	if (!name) {
		return {
			jsonrpc: '2.0',
			id: request.id,
			error: { code: -32602, message: 'Missing tool name' },
		};
	}
	if (!tool) {
		return {
			jsonrpc: '2.0',
			id: request.id,
			error: { code: -32602, message: `Unknown tool: ${name.slice(0, 64)}` },
		};
	}

	// Input validation errors are tool-execution errors (isError) so the
	// model can read the message and correct its call.
	const checked = validateArgs(tool.inputSchema, params.arguments);
	if (!checked.ok) {
		if (meta) meta.toolError = 'invalid_args';
		return toolResult(request, toolError(`Invalid arguments for ${tool.name}: ${checked.message}`));
	}
	const args = checked.args;
	if ('chain' in args) args.chain = canonicalName(args.chain, CHAIN_NAMES);
	if (args.scope === 'chain' && 'scope_value' in args) {
		args.scope_value = canonicalName(args.scope_value, CHAIN_NAMES);
	}
	if ('category' in args) args.category = canonicalName(args.category, CATEGORY_NAMES);
	if ('district' in args) args.district = canonicalName(args.district, DISTRICT_NAMES, districtKey);
	if (typeof args.scope_value === 'string') {
		if (args.scope === 'district') {
			args.scope_value = canonicalName(args.scope_value, DISTRICT_NAMES, districtKey);
		} else if (args.scope === 'urbanisation') {
			args.scope_value = looseEnum(args.scope_value, ['URBAN', 'SUBURBAN', 'RURAL']);
		} else if (args.scope === 'region') {
			args.scope_value = looseEnum(args.scope_value, ['semenanjung', 'borneo']);
		} else if (args.scope === 'chain_group') {
			args.scope_value = looseEnum(args.scope_value, ['supermarket', 'kedai-runcit', 'pasar']);
		}
	}

	// find_cheapest anchors on EITHER item_code OR category. This used to be a
	// top-level `anyOf` in the input_schema, but that shape 400s the Anthropic
	// Messages API, so the constraint is enforced here instead.
	if (tool.name === 'find_cheapest' && args.item_code == null && args.category == null) {
		if (meta) meta.toolError = 'invalid_args';
		return toolResult(
			request,
			toolError(
				"find_cheapest requires either 'item_code' (a specific SKU from search_items) or 'category' (an item_category name like 'BERAS')."
			)
		);
	}

	// Values the site requires only for some scopes or grains. Refused here so
	// an incomplete call spends no shared budget and never reaches upstream.
	const missing = missingConditionalArg(args);
	if (missing) {
		if (meta) meta.toolError = 'invalid_args';
		return toolResult(request, toolError(`Invalid arguments for ${tool.name}: ${missing}`));
	}

	// Shared tier last: a call that failed validation never reaches
	// upstream, so it must not spend the budget real lookups share.
	if (!(await underLimit(ctx.globalRl, 'global'))) {
		if (meta) meta.toolError = 'rate_limited_global';
		return toolResult(
			request,
			toolError(`Too many price lookups right now. Retry in about ${GLOBAL_RL_PERIOD_S} s.`)
		);
	}

	const res = await callUpstream(baseUrl, tool.name, args, {
		meta,
		upstreamKey: ctx.upstreamKey,
		caller: ctx.caller,
	});
	if (!res.ok) {
		if (meta) meta.toolError = res.errorClass;
		return toolResult(request, toolError(res.text));
	}
	return toolResult(request, {
		// MCP content convention: text blocks for serialisation,
		// with the raw payload also attached for structured clients.
		content: [{ type: 'text', text: JSON.stringify(res.data) }],
		structuredContent: res.data,
	});
}

/**
 * RPC method names that may be stored in telemetry as themselves: the
 * methods handleMCP answers plus the two notifications clients send.
 * Anything else is caller text and is stored as '<other>' (or
 * 'notifications/<other>'), so the method field never holds caller text
 * and a caller cannot pass as one of the '<http_*>' refusal labels.
 */
const KNOWN_METHODS: ReadonlySet<string> = new Set([
	'initialize',
	'tools/list',
	'tools/call',
	'prompts/list',
	'prompts/get',
	'completion/complete',
	'resources/list',
	'resources/read',
	'resources/templates/list',
	'ping',
	'notifications/initialized',
	'notifications/cancelled',
]);

function methodLabel(m: unknown): string {
	if (typeof m !== 'string') return '<other>';
	if (KNOWN_METHODS.has(m)) return m;
	return m.startsWith('notifications/') ? 'notifications/<other>' : '<other>';
}

async function handleMCP(
	request: MCPRequest,
	baseUrl: string,
	ctx: ToolCallContext = {}
): Promise<MCPResponse> {
	const { meta } = ctx;
	try {
		switch (request.method) {
			case 'initialize':
				return handleInitialize(request);
			case 'tools/list':
				return handleToolsList(request);
			case 'tools/call':
				return await handleToolCall(request, baseUrl, ctx);
			case 'prompts/list':
				return { jsonrpc: '2.0', id: request.id, result: { prompts: listPrompts() } };
			case 'prompts/get':
				return handlePromptsGet(request, meta);
			case 'completion/complete':
				return handleCompletion(request, meta);
			case 'resources/list':
				return { jsonrpc: '2.0', id: request.id, result: { resources: listResources() } };
			case 'resources/read':
				return handleResourcesRead(request, meta);
			case 'resources/templates/list':
				return { jsonrpc: '2.0', id: request.id, result: { resourceTemplates: [] } };
			case 'ping':
				return { jsonrpc: '2.0', id: request.id, result: {} };
			default:
				return {
					jsonrpc: '2.0',
					id: request.id,
					error: { code: -32601, message: `Method not found: ${String(request.method).slice(0, 64)}` },
				};
		}
	} catch (err) {
		console.error('[mcp] internal error', err instanceof Error ? err.message : String(err));
		return {
			jsonrpc: '2.0',
			id: request.id,
			error: { code: -32603, message: 'Internal error' },
		};
	}
}

// ---------------------------------------------------------------------
// Worker entrypoint
// ---------------------------------------------------------------------

const CORS_HEADERS: Record<string, string> = {
	'Access-Control-Allow-Origin': '*',
	'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
	'Access-Control-Allow-Headers':
		'Content-Type, Authorization, Mcp-Session-Id, MCP-Protocol-Version, Last-Event-ID',
	'Access-Control-Expose-Headers': 'Mcp-Session-Id',
};

function jsonResponse(body: unknown, status = 200, extra?: Record<string, string>): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: { 'Content-Type': 'application/json', ...CORS_HEADERS, ...extra },
	});
}

function rpcErrorResponse(status: number, code: number, message: string): Response {
	return jsonResponse({ jsonrpc: '2.0', id: null, error: { code, message } }, status);
}

// Origin validation (MCP Streamable HTTP: servers MUST validate Origin).
// No Origin = a server-to-server client (Claude.ai / ChatGPT connectors,
// SDK clients) → allowed. A browser Origin must be on this list.
const ALLOWED_ORIGIN_HOSTS: ReadonlySet<string> = new Set([
	'manamurah.com',
	'www.manamurah.com',
	'mcp.manamurah.com',
	'claude.ai',
	'claude.com',
	'chatgpt.com',
]);
const LOCAL_HOSTS: ReadonlySet<string> = new Set(['localhost', '127.0.0.1', '[::1]']);

/**
 * Telemetry class for a refused Origin, from a fixed list; the header itself
 * never reaches telemetry.
 *   known-host  an allowlisted host or a subdomain of one (wrong scheme, or a
 *               subdomain not on the list)
 *   localhost   a local host on a scheme other than http(s)
 *   extension   a browser extension origin (chrome-extension:, moz-extension:, ...)
 *   null        the opaque origin "null" (sandboxed frame, file:)
 *   invalid     not a parseable origin
 *   other       anything else
 */
type OriginClass = 'known-host' | 'localhost' | 'extension' | 'null' | 'invalid' | 'other';

function originClass(origin: string): OriginClass {
	if (origin === 'null') return 'null';
	let u: URL;
	try {
		u = new URL(origin);
	} catch {
		return 'invalid';
	}
	if (u.protocol.endsWith('-extension:')) return 'extension';
	if (LOCAL_HOSTS.has(u.hostname)) return 'localhost';
	for (const h of ALLOWED_ORIGIN_HOSTS) {
		if (u.hostname === h || u.hostname.endsWith(`.${h}`)) return 'known-host';
	}
	return 'other';
}

function isAllowedOrigin(origin: string | null): boolean {
	if (origin === null) return true;
	let u: URL;
	try {
		u = new URL(origin);
	} catch {
		return false;
	}
	if (LOCAL_HOSTS.has(u.hostname)) return u.protocol === 'http:' || u.protocol === 'https:';
	return u.protocol === 'https:' && ALLOWED_ORIGIN_HOSTS.has(u.hostname);
}

// tools/call limits (Workers Rate Limiting, per colo). Retry hints match
// the binding periods in wrangler.toml.
const CALLER_RL_PERIOD_S = 10;
const IP_RL_PERIOD_S = 60;
const GLOBAL_RL_PERIOD_S = 60;

/** true = allowed. Fails open when the binding is absent or throws. */
async function underLimit(rl: RateLimitBinding | undefined, key: string): Promise<boolean> {
	if (!rl) return true;
	try {
		return (await rl.limit({ key })).success;
	} catch {
		return true; // availability over strict limiting
	}
}

export default {
	async fetch(request: Request, env: Env): Promise<Response> {
		const url = new URL(request.url);
		const path = url.pathname;
		const baseUrl = env.MANAMURAH_API_BASE ?? 'https://manamurah.com';

		if (request.method === 'OPTIONS') {
			return new Response(null, { headers: CORS_HEADERS });
		}

		// MCP JSON-RPC endpoint
		if (path === '/mcp' || path === '/mcp/') {
			const userAgent = request.headers.get('user-agent');
			// Refusals below are recorded so a legitimate client locked out by
			// these checks shows up in manamurah_mcp (the Worker has no logs).
			// Only values from fixed lists are stored: no user agent, Origin or
			// header text.
			const refused = (method: string, extra: Partial<McpTelemetryPoint> = {}) =>
				recordMcp(env.WAE, { method, ok: false, errorCode: -32600, latencyMs: 0, ...extra });
			const origin = request.headers.get('origin');
			if (!isAllowedOrigin(origin)) {
				refused('<http_403_origin>', { clientName: originClass(origin ?? '') });
				return rpcErrorResponse(403, -32600, 'Origin not allowed');
			}
			if (request.method !== 'POST') {
				refused('<http_405>');
				return new Response('Method not allowed', {
					status: 405,
					headers: CORS_HEADERS,
				});
			}
			// A body that cannot be read (the stream failed) or parsed is a
			// -32700 parse error; neither may reject the handler.
			const parseError = (err: unknown): Response => {
				recordMcp(env.WAE, {
					method: '<parse_error>',
					ok: false,
					errorCode: -32700,
					userAgent,
					latencyMs: 0,
				});
				return jsonResponse(
					{
						jsonrpc: '2.0',
						id: null,
						error: {
							code: -32700,
							message: 'Parse error',
							data: err instanceof Error ? err.message : String(err),
						},
					},
					400
				);
			};
			let body: MCPRequest;
			let text: string | null;
			try {
				text = await readCapped(request, MAX_REQUEST_BYTES);
			} catch (err) {
				return parseError(err);
			}
			if (text === null) {
				refused('<http_413>');
				return rpcErrorResponse(413, -32600, 'Request too large');
			}
			try {
				body = JSON.parse(text) as MCPRequest;
			} catch (err) {
				return parseError(err);
			}
			// Batches are not supported: refuse them out loud instead of the
			// silent 202 a notification gets.
			if (Array.isArray(body)) {
				refused('<batch>');
				return rpcErrorResponse(
					400,
					-32600,
					'Batch requests are not supported; send one JSON-RPC message per POST.'
				);
			}
			// A JSON value that is not an object (a string, a number, true, null)
			// is not a JSON-RPC message: refuse it out loud too.
			if (body === null || typeof body !== 'object') {
				refused('<not_object>');
				return rpcErrorResponse(400, -32600, 'Invalid Request: the body must be one JSON-RPC message object.');
			}
			// The whole message envelope, in one place. A POST body is accepted
			// only if it is an object (checked above), "jsonrpc" is exactly the
			// string "2.0", "method" is a non-empty string, and "id" is absent
			// (a notification), a string or a number. Anything else is refused
			// before the notification check could 202 it. Recorded as '<other>'
			// (methodLabel of a non-method), with no user agent.
			const rpcId = (body as { id?: unknown }).id;
			if (
				(body as { jsonrpc?: unknown }).jsonrpc !== '2.0' ||
				typeof body.method !== 'string' ||
				body.method === '' ||
				(rpcId !== undefined && typeof rpcId !== 'string' && typeof rpcId !== 'number')
			) {
				refused('<other>');
				return rpcErrorResponse(
					400,
					-32600,
					'Invalid Request: jsonrpc must be "2.0", method a non-empty string, and id absent, a string or a number.'
				);
			}
			// The header applies to requests AFTER initialize; on initialize the
			// version is negotiated in the body (a client may send its own latest
			// there), so only later requests are held to the accepted set.
			const protoHeader = request.headers.get('mcp-protocol-version');
			if (
				protoHeader !== null &&
				body?.method !== 'initialize' &&
				!ACCEPTED_PROTOCOL_HEADERS.has(protoHeader)
			) {
				refused('<http_400_version>', { clientVersion: protocolClass(protoHeader) });
				return rpcErrorResponse(
					400,
					-32600,
					`Unsupported MCP-Protocol-Version '${protoHeader.slice(0, 32)}'. Supported: ${[...SUPPORTED_PROTOCOL_VERSIONS].join(', ')}.`
				);
			}
			const meta: CallMeta = {};
			const startedAt = Date.now();

			// JSON-RPC notifications (no `id`, e.g. `notifications/initialized`
			// that clients send right after `initialize`) expect no response.
			// Ack with 202 and record as ok instead of running the method
			// switch, which would 404 them as `method_not_found` and inflate
			// the error count.
			const isNotification =
				(typeof body?.method === 'string' && body.method.startsWith('notifications/')) ||
				body?.id === undefined;
			if (isNotification) {
				recordMcp(env.WAE, {
					method: methodLabel(body?.method),
					ok: true,
					userAgent,
					latencyMs: Date.now() - startedAt
				});
				return new Response(null, { status: 202, headers: CORS_HEADERS });
			}

			// Opaque caller key: HMAC-SHA-256 (key = MCP_UPSTREAM_KEY; plain SHA-256
			// when unset) of the edge IP's bucket (IPv4 whole,
			// IPv6 /64) + Mcp-Session-Id (first 16 hex). Keys the limiters below
			// and is sent upstream as x-mcp-caller (contract in upstream.ts).
			// The raw IP never leaves.
			const ipPart = ipBucket(request.headers.get('cf-connecting-ip'));
			const caller = await callerHash(
				ipPart,
				request.headers.get('mcp-session-id') ?? '',
				env.MCP_UPSTREAM_KEY || undefined
			);

			// Rate-limit completion/complete (highest-volume, in-memory method —
			// the upstream limit never sees it). Native CF binding, keyed on the
			// caller hash (not the client-chosen session id alone). On trip,
			// return an empty completion set (not an error). Fail-open if the
			// binding is absent or throws.
			const isCompletion = body?.method === 'completion/complete';
			if (isCompletion && env.COMPLETION_RL) {
				const key = caller;
				try {
					const { success } = await env.COMPLETION_RL.limit({ key });
					if (!success) {
						if (Math.random() < 0.1)
							recordMcp(env.WAE, {
								method: 'completion/complete',
								ok: true,
								completionRef: '<ratelimited>',
								matchCount: 0,
								userAgent,
								latencyMs: Date.now() - startedAt,
							});
						return jsonResponse({
							jsonrpc: '2.0',
							id: body.id,
							result: { completion: { values: [], total: 0, hasMore: false } },
						});
					}
				} catch {
					// fail open — availability over strict limiting
				}
			}

			// Rate-limit tools/call (the only method that reaches manamurah.com):
			// per caller first, then per IP; the shared per-colo tier is spent in
			// handleToolCall after validation. On trip, an
			// isError tool result with a retry hint, so the model can tell the
			// user instead of failing silently.
			let response: MCPResponse;
			const isToolCall = body?.method === 'tools/call';
			let tripped = 0; // retry hint in seconds; 0 = not limited
			let trippedTier = ''; // which limiter tripped, for telemetry only
			if (isToolCall) {
				// Per-IP tier: the session id is client-chosen, so (ip|session)
				// alone can be rotated. Keyed on a hash, never the raw IP; set
				// well above one caller's share so a shared vendor egress IP
				// (many connector users) is not throttled as one person.
				const ipKey = `ip:${await callerHash(ipPart, '', env.MCP_UPSTREAM_KEY || undefined)}`;
				if (!(await underLimit(env.TOOL_CALLER_RL, caller))) {
					tripped = CALLER_RL_PERIOD_S;
					trippedTier = 'caller';
				} else if (!(await underLimit(env.TOOL_IP_RL, ipKey))) {
					tripped = IP_RL_PERIOD_S;
					trippedTier = 'ip';
				}
			}
			if (tripped) {
				const toolName = (body.params as { name?: unknown } | undefined)?.name;
				if (typeof toolName === 'string' && TOOL_BY_NAME.has(toolName)) meta.tool = toolName;
				meta.toolError = `rate_limited_${trippedTier}`;
				response = {
					jsonrpc: '2.0',
					id: body.id,
					result: toolError(
						`Too many price lookups right now. Retry in about ${tripped} s.`
					),
				};
			} else {
				response = await handleMCP(body, baseUrl, {
					meta,
					upstreamKey: env.MCP_UPSTREAM_KEY || undefined,
					caller,
					globalRl: env.TOOL_GLOBAL_RL,
				});
			}
			// clientInfo is only present on the `initialize` request; for
			// every other method it stays '-' (the per-call client signal
			// is the User-Agent, captured on all requests).
			const clientInfo =
				body?.method === 'initialize'
					? (
							body?.params as
								| { clientInfo?: { name?: string; version?: string } }
								| undefined
						)?.clientInfo
					: undefined;
			// Completion is per-keystroke (highest volume) — sample at 10%; keep
			// 100% on every other method.
			if (!isCompletion || Math.random() < 0.1) {
				recordMcp(env.WAE, {
					method: methodLabel(body?.method),
					tool: meta.tool,
					resource: meta.resource,
					prompt: meta.prompt,
					completionRef: meta.completionRef,
					matchCount: meta.matchCount,
					ok: !response.error && !meta.toolError,
					errorCode: response.error?.code,
					errorClass: meta.toolError,
					backendStatus: meta.backendStatus,
					clientName: clientInfo?.name,
					clientVersion: clientInfo?.version,
					userAgent,
					latencyMs: Date.now() - startedAt,
				});
			}
			// Sessionless server, but issue an Mcp-Session-Id on initialize so
			// clients behind a shared egress IP (vendor connectors) get distinct
			// caller keys. Never validated or required; DELETE stays 405.
			const sessionHeader: Record<string, string> | undefined =
				body?.method === 'initialize' && !response.error
					? { 'Mcp-Session-Id': crypto.randomUUID() }
					: undefined;
			return jsonResponse(response, 200, sessionHeader);
		}

		// Changelog — markdown so registry crawlers / curl users can read
		// release notes without cloning the repo. Mirror of CHANGELOG.md
		// at repo root (kept in sync via src/changelog.ts).
		if (path === '/changelog' || path === '/changelog/') {
			return new Response(CHANGELOG_MARKDOWN, {
				status: 200,
				headers: {
					'Content-Type': 'text/markdown; charset=utf-8',
					'Cache-Control': 'public, max-age=300',
					...CORS_HEADERS,
				},
			});
		}

		// MCP Server Card (SEP-2127 / .well-known discovery) — lets agents
		// like ChatGPT, Claude Desktop, and registry crawlers
		// auto-discover this server's transport, name, and version
		// without speaking JSON-RPC. Path is the one isitagentready.com's
		// validator probes; SEP-2127 also accepts /.well-known/mcp-server-card
		// (extensionless) so we serve there too as an alias.
		if (
			path === '/.well-known/mcp/server-card.json' ||
			path === '/.well-known/mcp-server-card' ||
			path === '/.well-known/mcp-server-card/'
		) {
			return jsonResponse({
				$schema:
					'https://static.modelcontextprotocol.io/schemas/v1/server-card.schema.json',
				name: 'com.manamurah/mcp-server',
				version: SERVER_VERSION,
				title: 'ManaMurah MCP Server',
				description:
					'MCP server for Malaysian PriceCatcher consumer price data — 15 strongly-typed tools (search items, find cheapest premise, price history, MoM/YoY trends, basket watch, top movers, chain monthly movers, region gap ranker, more) + 6 reference resources (item catalogue, states, categories, chains, catalogue build week, methodology) + 4 guided prompts (fact-check a price claim, monthly basket cost, state-vs-national, where-is-cheapest) with argument autocomplete, sourced from data.gov.my PriceCatcher.',
				websiteUrl: 'https://mcp.manamurah.com/',
				repository: {
					url: 'https://github.com/manamurah/mcp-server',
					source: 'github',
				},
				icons: [
					{
						src: 'https://manamurah.com/apple-touch-icon.png',
						sizes: ['180x180'],
						mimeType: 'image/png',
					},
				],
				remotes: [
					{
						type: 'streamable-http',
						url: 'https://mcp.manamurah.com/mcp',
						supportedProtocolVersions: [...SUPPORTED_PROTOCOL_VERSIONS],
					},
				],
				_meta: {
					license: 'MIT',
					publisher: 'manamurah.com',
					data_source: 'https://data.gov.my PriceCatcher',
					data_license: 'Open Data Licence (Malaysia)',
					auth: 'none — public read-only',
					privacy: 'https://manamurah.com/privacy',
					terms: 'https://manamurah.com/terms',
					support: 'mailto:admin@manamurah.com',
					rate_limit: RATE_LIMIT_TEXT,
					tool_count: TOOLS.length,
					resource_count: RESOURCES.length,
					prompt_count: PROMPTS.length,
				},
			});
		}

		// Root — self-describing manifest for registries, crawlers, and
		// humans hitting the URL in a browser. Includes the full tool
		// catalogue (with input schemas) so a directory can index every
		// tool's contract in one GET, no JSON-RPC needed. Lightweight
		// (~6 KB) and served from edge — fine to leave uncached client-
		// side so a fresh deploy is reflected immediately.
		if (path === '/' || path === '') {
			return jsonResponse({
				// Identity
				name: SERVER_PACKAGE_NAME,
				version: SERVER_VERSION,
				description:
					'MCP server for Malaysian PriceCatcher consumer price data. 15 strongly-typed tools proxied from manamurah.com, plus 6 embedded reference resources and 4 guided prompts with argument autocomplete.',
				publisher: 'manamurah.com',
				license: 'MIT',

				// Discovery
				homepage: 'https://manamurah.com',
				documentation: 'https://github.com/manamurah/mcp-server#readme',
				privacy: 'https://manamurah.com/privacy',
				terms: 'https://manamurah.com/terms',
				support: 'mailto:admin@manamurah.com',
				changelog: 'https://mcp.manamurah.com/changelog',
				icon: 'https://manamurah.com/apple-touch-icon.png',

				// Protocol
				protocolVersion: PROTOCOL_VERSION,
				capabilities: {
					tools: {},
					prompts: { listChanged: false },
					resources: { listChanged: false },
					completions: {},
				},
				endpoints: {
					mcp: '/mcp',
					changelog: '/changelog',
					server_card: '/.well-known/mcp/server-card.json',
				},

				// Tool catalogue — full schemas so registries can index in one GET.
				tool_count: TOOLS.length,
				tools: TOOLS,

				// Reference resources — descriptors (read them over JSON-RPC
				// resources/read; payloads are embedded reference data, no prices).
				resource_count: RESOURCES.length,
				resources: listResources(),

				// Guided prompts — slash-command templates (run via prompts/get;
				// arguments autocomplete via completion/complete). BM output.
				prompt_count: PROMPTS.length,
				prompts: listPrompts(),

				// Versioning policy
				versioning: ROOT_VERSIONING,

				// Data lineage
				data_source: 'https://data.gov.my PriceCatcher',
				data_license: 'Open Data Licence (Malaysia) — public government data',
				upstream: baseUrl,

				// Operational
				rate_limit: `${RATE_LIMIT_TEXT}; a limited call returns isError with a retry hint`,
				auth: 'none — public read-only',
			});
		}

		return new Response('Not Found', { status: 404, headers: CORS_HEADERS });
	},
};
