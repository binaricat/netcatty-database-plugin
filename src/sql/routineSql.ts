/**
 * multi-database SQL builders for Routine execution (IN/OUT/INOUT), Sequences,
 * MySQL Scheduled Events, Trigger Enable/Disable, Materialized View refresh,
 * and Create/Drop Database & Schema.
 * 100% pure TypeScript — zero Node imports.
 */

import { buildDropObjectSql, qualifiedTableName, quoteIdent, quoteSqlLiteral } from '../drivers/sqlDialect';
import { resolveEngineFamily, type DatabaseEngineId, type DropObjectKind, type SqlDialect } from '../drivers/types';

export interface ParsedRoutineParam {
  name: string;
  mode: 'IN' | 'OUT' | 'INOUT';
  dataType: string;
  defaultValue?: string;
}

const GENERIC_TYPE_PREFIX_RE = /(?:^|[^A-Za-z0-9_$])(?:ARRAY|STRUCT|MAP|RANGE|TABLE)\s*$/i;
const SNOWFLAKE_DROP_ARG_TYPE_RE =
  /^(?:NUMBER|DECIMAL|NUMERIC|INT|INTEGER|BIGINT|SMALLINT|TINYINT|BYTEINT|FLOAT|FLOAT4|FLOAT8|DOUBLE(?:\s+PRECISION)?|REAL|VARCHAR|CHAR|CHARACTER|STRING|TEXT|BINARY|VARBINARY|BOOLEAN|DATE|DATETIME|TIME|TIMESTAMP|TIMESTAMP_LTZ|TIMESTAMP_NTZ|TIMESTAMP_TZ|VARIANT|OBJECT|ARRAY|GEOGRAPHY|GEOMETRY)(?:\s*\(\s*\d+(?:\s*,\s*\d+)?\s*\))?$/i;

/**
 * Parse PostgreSQL / MySQL / MSSQL routine parameter signature string into structured params.
 * Handles e.g. `IN p_id integer, OUT p_total numeric, INOUT p_tag text DEFAULT 'x'`
 * or MSSQL `@id INT, @total DECIMAL(10,2) OUTPUT`.
 */
export function parseRoutineParameters(
  rawArgs: string | undefined,
  dialect: SqlDialect,
  engine?: string,
): ParsedRoutineParam[] {
  const text = (rawArgs ?? '').trim();
  if (!text) return [];
  // Strip outer parentheses if present
  const inner = text.startsWith('(') && text.endsWith(')') ? text.slice(1, -1).trim() : text;
  if (!inner) return [];

  const allowAngleGenerics =
    engine !== undefined
      ? engine === 'bigquery' || engine === 'databricks'
      : dialect === 'postgres';

  // Split by top-level commas (respecting nested parens e.g. DECIMAL(10, 2) and angle-bracket generics e.g. STRUCT<a INT64, b STRING>)
  const parts: string[] = [];
  let depth = 0;
  let angleDepth = 0;
  let inQuote: string | null = null;
  let current = '';
  let topLevelText = '';
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i];
    if (inQuote) {
      current += ch;
      if (ch === inQuote && inner[i - 1] !== '\\') inQuote = null;
      continue;
    }
    if (ch === "'" || ch === '"') {
      inQuote = ch;
      current += ch;
      continue;
    }
    if (ch === '(') depth++;
    else if (ch === ')') depth = Math.max(0, depth - 1);
    else if (
      ch === '<' &&
      allowAngleGenerics &&
      depth === 0 &&
      !/\s+(?:DEFAULT\b|=)/i.test(topLevelText) &&
      GENERIC_TYPE_PREFIX_RE.test(current)
    ) {
      angleDepth++;
    } else if (ch === '>' && angleDepth > 0) {
      angleDepth--;
    } else if (ch === ',' && depth === 0 && angleDepth === 0) {
      if (current.trim()) parts.push(current.trim());
      current = '';
      topLevelText = '';
      continue;
    }
    if (depth === 0 && angleDepth === 0) topLevelText += ch;
    current += ch;
  }
  if (current.trim()) parts.push(current.trim());

  const results: ParsedRoutineParam[] = [];
  for (let idx = 0; idx < parts.length; idx++) {
    let seg = parts[idx].trim();
    if (!seg) continue;

    // Extract DEFAULT clause if present
    let defaultValue: string | undefined;
    const defMatch = seg.match(/\s+(?:DEFAULT|=)\s+(.+)$/i);
    if (defMatch) {
      defaultValue = defMatch[1].trim();
      seg = seg.slice(0, defMatch.index).trim();
    }

    let mode: 'IN' | 'OUT' | 'INOUT' = 'IN';
    if (dialect === 'mssql') {
      if (/\b(?:OUTPUT|OUT)\b/i.test(seg)) {
        mode = 'OUT';
        seg = seg.replace(/\s*\b(?:OUTPUT|OUT)\b/gi, '').trim();
      }
      const tokens = seg.split(/\s+/);
      const rawName = tokens[0]?.startsWith('@') ? tokens[0] : `@param_${idx + 1}`;
      const dataType = tokens.length > 1 ? tokens.slice(1).join(' ') : 'NVARCHAR(MAX)';
      results.push({ name: rawName, mode, dataType, defaultValue });
      continue;
    }

    if (dialect === 'trino') {
      // Trino / PrestoSQL SHOW FUNCTIONS supplies a comma-separated list of complete types (no param names).
      results.push({ name: `arg_${idx + 1}`, mode: 'IN', dataType: seg, defaultValue });
      continue;
    }

    const modeMatch = seg.match(/^(INOUT|IN|OUT|VARIADIC)\s+(.+)$/i);
    if (modeMatch) {
      const kw = modeMatch[1].toUpperCase();
      if (kw === 'OUT' || kw === 'INOUT') mode = kw;
      seg = modeMatch[2].trim();
    }

    if (engine === 'snowflake' && SNOWFLAKE_SIMPLE_SCALAR_TYPE_RE.test(seg)) {
      results.push({ name: `arg_${idx + 1}`, mode, dataType: seg, defaultValue });
      continue;
    }

    const quotedNameMatch = seg.match(/^("(?:[^"]|"")*"|`(?:[^`]|``)*`)\s+(.+)$/);
    if (quotedNameMatch) {
      const rawQuoted = quotedNameMatch[1];
      const name = rawQuoted.startsWith('"')
        ? rawQuoted.slice(1, -1).replaceAll('""', '"')
        : rawQuoted.slice(1, -1).replaceAll('``', '`');
      results.push({ name, mode, dataType: quotedNameMatch[2].trim(), defaultValue });
      continue;
    }

    const tokens = seg.split(/\s+/);
    if (tokens.length === 1) {
      results.push({ name: `arg_${idx + 1}`, mode, dataType: tokens[0], defaultValue });
    } else {
      const name = tokens[0].replace(/^["`]|["`]$/g, '');
      const dataType = tokens.slice(1).join(' ');
      results.push({ name, mode, dataType, defaultValue });
    }
  }
  return results;
}

const EXACT_NUMERIC_LITERAL_RE = /^[+-]?(?:\d+(?:\.\d+)?|\.\d+)(?:[eE][+-]?\d+)?$/;
const NUMERIC_TYPE_RE =
  /^(?:INT\d*|BIGINT|SMALLINT|TINYINT|MEDIUMINT|INTEGER|HUGEINT|BYTEINT|NUMERIC|BIGNUMERIC|BIGDECIMAL|NUMBER|DECIMAL|DEC|FIXED|REAL|FLOAT\d*|DOUBLE|MONEY|SMALLMONEY)\b/;
const TRINO_SIMPLE_SCALAR_TYPE_RE =
  /^(?:BOOLEAN|INT|INTEGER|BIGINT|DOUBLE(?:\s+PRECISION)?|DECIMAL(?:\s*\(\s*\d+(?:\s*,\s*\d+)?\s*\))?|VARCHAR(?:\s*\(\s*\d+\s*\))?)$/i;
const SNOWFLAKE_SIMPLE_SCALAR_TYPE_RE =
  /^(?:(?:NUMBER|DECIMAL|NUMERIC)(?:\s*\(\s*\d+(?:\s*,\s*\d+)?\s*\))?|INT|INTEGER|BIGINT|SMALLINT|TINYINT|BYTEINT|FLOAT|FLOAT4|FLOAT8|DOUBLE(?:\s+PRECISION)?|REAL|(?:VARCHAR|CHAR|CHARACTER|STRING|TEXT)(?:\s*\(\s*\d+\s*\))?|BOOLEAN)$/i;
const BIGQUERY_SIMPLE_SCALAR_TYPE_RE =
  /^(?:BOOL|BOOLEAN|INT64|INT|SMALLINT|INTEGER|BIGINT|TINYINT|BYTEINT|FLOAT64|(?:NUMERIC|DECIMAL|BIGNUMERIC|BIGDECIMAL)(?:\s*\(\s*\d+(?:\s*,\s*\d+)?\s*\))?|STRING(?:\s*\(\s*\d+\s*\))?)$/i;
const DATABRICKS_SIMPLE_SCALAR_TYPE_RE =
  /^(?:BOOL|BOOLEAN|TINYINT|SMALLINT|INT|INTEGER|BIGINT|FLOAT|REAL|DOUBLE|(?:DECIMAL|DEC|NUMERIC)(?:\s*\(\s*\d+(?:\s*,\s*\d+)?\s*\))?|STRING|(?:VARCHAR|CHAR)(?:\s*\(\s*\d+\s*\))?)$/i;

/**
 * Extract the parenthesized argument-type signature required by Snowflake
 * `DROP FUNCTION` / `DROP PROCEDURE` from `INFORMATION_SCHEMA` `argument_signature`.
 * Returns `null` when the signature is missing or contains unsupported argument forms.
 */
export function formatSnowflakeRoutineDropSignature(rawArgs: string | undefined): string | null {
  if (rawArgs === undefined) return null;
  const trimmed = rawArgs.trim();
  if (!trimmed.startsWith('(') || !trimmed.endsWith(')')) return null;
  const inner = trimmed.slice(1, -1).trim();
  if (!inner) return '()';

  const segments: string[] = [];
  let depth = 0;
  let inQuote: string | null = null;
  let current = '';
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i];
    if (inQuote) {
      current += ch;
      if (ch === inQuote) {
        if (inner[i + 1] === inQuote) {
          current += inner[++i];
          continue;
        }
        if (inQuote === "'" && inner[i - 1] === '\\') continue;
        inQuote = null;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      inQuote = ch;
      current += ch;
      continue;
    }
    if (ch === '(') depth++;
    else if (ch === ')') {
      if (depth === 0) return null;
      depth--;
    } else if (ch === ',' && depth === 0) {
      segments.push(current.trim());
      current = '';
      continue;
    }
    current += ch;
  }
  if (inQuote || depth !== 0) return null;
  segments.push(current.trim());

  const argTypes: string[] = [];
  for (const rawSeg of segments) {
    if (!rawSeg) return null;
    // Strip optional top-level DEFAULT clause.
    let seg = rawSeg;
    let d = 0;
    let q: string | null = null;
    for (let i = 0; i < rawSeg.length; i++) {
      const ch = rawSeg[i];
      if (q) {
        if (ch === q) {
          if (rawSeg[i + 1] === q) {
            i++;
            continue;
          }
          if (q === "'" && rawSeg[i - 1] === '\\') continue;
          q = null;
        }
        continue;
      }
      if (ch === "'" || ch === '"') {
        q = ch;
        continue;
      }
      if (ch === '(') d++;
      else if (ch === ')') d = Math.max(0, d - 1);
      else if (d === 0 && /\s/.test(ch)) {
        const rest = rawSeg.slice(i);
        if (/^\s+DEFAULT\b/i.test(rest)) {
          seg = rawSeg.slice(0, i).trim();
          break;
        }
      }
    }
    if (SNOWFLAKE_DROP_ARG_TYPE_RE.test(seg)) {
      argTypes.push(seg);
      continue;
    }
    let body = seg.replace(/^(?:INOUT|IN|OUT)\s+/i, '').trim();
    if (body.startsWith('"')) {
      const m = body.match(/^"(?:[^"]|"")*"\s+(.+)$/);
      if (!m) return null;
      body = m[1].trim();
    } else {
      const m = body.match(/^[A-Za-z_][A-Za-z0-9_$]*\s+(.+)$/);
      if (!m) return null;
      body = m[1].trim();
    }
    if (!SNOWFLAKE_DROP_ARG_TYPE_RE.test(body)) return null;
    argTypes.push(body);
  }
  return `(${argTypes.join(', ')})`;
}

const TRINO_DROP_ARG_TYPE_RE = /^[A-Za-z][A-Za-z0-9_(),\s]*$/;

/**
 * Format and validate a parenthesized argument-type signature for Trino / PrestoSQL
 * `DROP FUNCTION` from `SHOW FUNCTIONS` `Argument Types` (which is `""` for 0-arg functions).
 * Returns `null` when the signature is missing or cannot be validated safely.
 */
export function formatTrinoRoutineDropSignature(rawArgs: string | undefined): string | null {
  if (rawArgs === undefined) return null;
  let inner = rawArgs.trim();
  if (inner.startsWith('(') && inner.endsWith(')')) {
    let depth = 0;
    let wrapsWhole = true;
    for (let i = 0; i < inner.length; i++) {
      if (inner[i] === '(') depth++;
      else if (inner[i] === ')') {
        depth--;
        if (depth === 0 && i < inner.length - 1) {
          wrapsWhole = false;
          break;
        }
      }
    }
    if (depth !== 0) return null;
    if (wrapsWhole) inner = inner.slice(1, -1).trim();
  }
  if (!inner) return '()';

  const segments: string[] = [];
  let depth = 0;
  let current = '';
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i];
    if (ch === '(') depth++;
    else if (ch === ')') {
      if (depth === 0) return null;
      depth--;
    } else if (ch === ',' && depth === 0) {
      segments.push(current.trim());
      current = '';
      continue;
    }
    current += ch;
  }
  if (depth !== 0) return null;
  segments.push(current.trim());

  const validated: string[] = [];
  for (const seg of segments) {
    if (!seg || !TRINO_DROP_ARG_TYPE_RE.test(seg)) return null;
    validated.push(seg);
  }
  return `(${validated.join(', ')})`;
}

const PG_MODIFIER_CONTENT_RE = /^[A-Za-z0-9_.,\s+-]*$/;
const PG_DISALLOWED_STANDALONE_TYPE_KEYWORDS = new Set([
  'in',
  'out',
  'inout',
  'variadic',
  'default',
  'table',
  'setof',
  'array',
]);
const PG_INTERVAL_SINGLE_FIELDS = new Set(['year', 'month', 'day', 'hour', 'minute', 'second']);
const PG_INTERVAL_RANGE_START_FIELDS = new Set(['year', 'day', 'hour', 'minute']);
const PG_INTERVAL_RANGE_END_FIELDS = new Set(['month', 'hour', 'minute', 'second']);
const PG_BASE_TYPE_ALIASES: Record<string, string> = {
  int: 'integer',
  int4: 'integer',
  int2: 'smallint',
  int8: 'bigint',
  float4: 'real',
  float8: 'double precision',
  bool: 'boolean',
  varchar: 'character varying',
  char: 'character',
  decimal: 'numeric',
  timestamptz: 'timestamp with time zone',
  timetz: 'time with time zone',
};

interface PgParamAtom {
  identParts: Array<{ raw: string; quoted: boolean }>;
  modifier?: string;
  arraySuffix?: string;
}

export function isPostgresRoutineEngine(dialect: SqlDialect, engine?: string): boolean {
  if (engine) {
    return resolveEngineFamily(engine as DatabaseEngineId) === 'postgres';
  }
  return dialect === 'postgres';
}

function parsePgParamAtoms(segment: string): PgParamAtom[] | null {
  const atoms: PgParamAtom[] = [];
  let i = 0;
  const len = segment.length;

  const readIdentPart = (): { raw: string; quoted: boolean } | null => {
    if (i >= len) return null;
    if (segment[i] === '"') {
      const start = i++;
      let closed = false;
      while (i < len) {
        if (segment[i] === '"') {
          if (segment[i + 1] === '"') {
            i += 2;
            continue;
          }
          i++;
          closed = true;
          break;
        }
        i++;
      }
      if (!closed || i - start <= 2) return null;
      return { raw: segment.slice(start, i), quoted: true };
    }
    if (/[A-Za-z_]/.test(segment[i])) {
      const start = i++;
      while (i < len && /[A-Za-z0-9_$]/.test(segment[i])) i++;
      return { raw: segment.slice(start, i), quoted: false };
    }
    return null;
  };

  while (i < len) {
    while (i < len && /\s/.test(segment[i])) i++;
    if (i >= len) break;

    const first = readIdentPart();
    if (!first) return null;
    const identParts = [first];

    while (i < len) {
      let look = i;
      while (look < len && /\s/.test(segment[look])) look++;
      if (segment[look] !== '.') break;
      look++;
      while (look < len && /\s/.test(segment[look])) look++;
      i = look;
      const nextPart = readIdentPart();
      if (!nextPart || identParts.length >= 2) return null;
      identParts.push(nextPart);
    }

    let modifier: string | undefined;
    let look = i;
    while (look < len && /\s/.test(segment[look])) look++;
    if (look < len && segment[look] === '(') {
      const modStart = look + 1;
      let modEnd = modStart;
      let depth = 1;
      while (modEnd < len && depth > 0) {
        if (segment[modEnd] === '(') depth++;
        else if (segment[modEnd] === ')') depth--;
        modEnd++;
      }
      if (depth !== 0) return null;
      const inner = segment.slice(modStart, modEnd - 1);
      if (!PG_MODIFIER_CONTENT_RE.test(inner)) return null;
      const normInner = inner.replace(/\s*,\s*/g, ', ').replace(/\s+/g, ' ').trim();
      modifier = `(${normInner})`;
      i = modEnd;
    }

    let arrayCount = 0;
    while (i < len) {
      let arrLook = i;
      while (arrLook < len && /\s/.test(segment[arrLook])) arrLook++;
      if (segment[arrLook] !== '[') break;
      const closeBracket = segment.indexOf(']', arrLook + 1);
      if (closeBracket < 0) return null;
      const inside = segment.slice(arrLook + 1, closeBracket);
      if (!/^\s*\d*\s*$/.test(inside)) return null;
      arrayCount++;
      i = closeBracket + 1;
    }

    atoms.push({
      identParts,
      ...(modifier ? { modifier } : {}),
      ...(arrayCount > 0 ? { arraySuffix: '[]'.repeat(arrayCount) } : {}),
    });
  }

  return atoms;
}

function unquotedPgWord(atom: PgParamAtom): string | null {
  if (atom.identParts.length !== 1 || atom.identParts[0].quoted) return null;
  return atom.identParts[0].raw.toLowerCase();
}

function plainPgWord(atom: PgParamAtom): string | null {
  if (atom.modifier || atom.arraySuffix) return null;
  return unquotedPgWord(atom);
}

function formatSinglePgAtom(atom: PgParamAtom): string | null {
  if (atom.identParts.length === 1 && !atom.identParts[0].quoted) {
    const lower = atom.identParts[0].raw.toLowerCase();
    if (PG_DISALLOWED_STANDALONE_TYPE_KEYWORDS.has(lower)) return null;
    if (lower === 'timestamptz') {
      return `timestamp${atom.modifier ?? ''} with time zone${atom.arraySuffix ?? ''}`;
    }
    if (lower === 'timetz') {
      return `time${atom.modifier ?? ''} with time zone${atom.arraySuffix ?? ''}`;
    }
    const base = PG_BASE_TYPE_ALIASES[lower] ?? lower;
    return `${base}${atom.modifier ?? ''}${atom.arraySuffix ?? ''}`;
  }
  const qualified = atom.identParts.map((p) => (p.quoted ? p.raw : p.raw.toLowerCase())).join('.');
  return `${qualified}${atom.modifier ?? ''}${atom.arraySuffix ?? ''}`;
}

function formatMultiWordPgType(atoms: PgParamAtom[]): string | null {
  if (atoms.length < 2) return null;

  // Handle `<type> ARRAY` / `<type> ARRAY[n]` suffix on any single- or multi-word type.
  const last = atoms[atoms.length - 1];
  if (!last.modifier && unquotedPgWord(last) === 'array') {
    const prefix = atoms.slice(0, -1);
    const baseType = prefix.length === 1 ? formatSinglePgAtom(prefix[0]) : formatMultiWordPgType(prefix);
    if (!baseType || baseType.endsWith('[]')) return null;
    return `${baseType}[]`;
  }

  if (atoms.length === 2) {
    const w0 = plainPgWord(atoms[0]);
    const w1 = unquotedPgWord(atoms[1]);
    if (!w0 || !w1) return null;
    if (w0 === 'double' && w1 === 'precision' && !atoms[1].modifier) {
      return `double precision${atoms[1].arraySuffix ?? ''}`;
    }
    if ((w0 === 'character' || w0 === 'char') && w1 === 'varying') {
      return `character varying${atoms[1].modifier ?? ''}${atoms[1].arraySuffix ?? ''}`;
    }
    if (w0 === 'bit' && w1 === 'varying') {
      return `bit varying${atoms[1].modifier ?? ''}${atoms[1].arraySuffix ?? ''}`;
    }
    if (w0 === 'national' && (w1 === 'character' || w1 === 'char')) {
      return `character${atoms[1].modifier ?? ''}${atoms[1].arraySuffix ?? ''}`;
    }
    if (w0 === 'interval' && PG_INTERVAL_SINGLE_FIELDS.has(w1)) {
      return `interval ${w1}${atoms[1].modifier ?? ''}${atoms[1].arraySuffix ?? ''}`;
    }
    return null;
  }

  if (atoms.length === 3) {
    const w0 = plainPgWord(atoms[0]);
    const w1 = plainPgWord(atoms[1]);
    const w2 = unquotedPgWord(atoms[2]);
    if (w0 === 'national' && (w1 === 'character' || w1 === 'char') && w2 === 'varying') {
      return `character varying${atoms[2].modifier ?? ''}${atoms[2].arraySuffix ?? ''}`;
    }
    return null;
  }

  if (atoms.length === 4) {
    const w0 = unquotedPgWord(atoms[0]);
    const w1 = plainPgWord(atoms[1]);
    const w2 = plainPgWord(atoms[2]);
    const w3 = unquotedPgWord(atoms[3]);
    if (
      (w0 === 'timestamp' || w0 === 'time') &&
      !atoms[0].arraySuffix &&
      (w1 === 'with' || w1 === 'without') &&
      w2 === 'time' &&
      w3 === 'zone' &&
      !atoms[3].modifier
    ) {
      return `${w0}${atoms[0].modifier ?? ''} ${w1} time zone${atoms[3].arraySuffix ?? ''}`;
    }
    if (
      plainPgWord(atoms[0]) === 'interval' &&
      w1 !== null &&
      PG_INTERVAL_RANGE_START_FIELDS.has(w1) &&
      w2 === 'to' &&
      w3 !== null &&
      PG_INTERVAL_RANGE_END_FIELDS.has(w3)
    ) {
      return `interval ${w1} to ${w3}${atoms[3].modifier ?? ''}${atoms[3].arraySuffix ?? ''}`;
    }
  }

  return null;
}

/**
 * Extract the canonical parenthesized input-type signature for a PostgreSQL routine
 * (stripping parameter names, DEFAULT clauses, and OUT parameters for both functions
 * and procedures, matching `pg_proc.proargtypes` uniqueness).
 * Returns `null` when the signature is missing or cannot be parsed safely.
 */
export function formatPostgresRoutineIdentitySignature(
  rawArgs: string | undefined,
): string | null {
  return formatPostgresRoutineDropSignature(rawArgs, 'function');
}

/**
 * Extract the canonical parenthesized signature for a PostgreSQL `DROP FUNCTION` /
 * `DROP PROCEDURE` statement (stripping parameter names, DEFAULT clauses, and function
 * OUT parameters; procedures keep `OUT <type>` for exact `DROP PROCEDURE` syntax).
 * Returns `null` when the signature is missing or cannot be parsed safely.
 */
export function formatPostgresRoutineDropSignature(
  rawArgs: string | undefined,
  kind: 'function' | 'procedure' = 'function',
): string | null {
  if (rawArgs === undefined) return null;
  let inner = rawArgs.trim();
  if (inner.startsWith('(') && inner.endsWith(')')) {
    let depth = 0;
    let inQuote: "'" | '"' | null = null;
    let wrapsWhole = true;
    for (let i = 0; i < inner.length; i++) {
      const ch = inner[i];
      if (inQuote) {
        if (ch === inQuote) {
          if (inner[i + 1] === inQuote) {
            i++;
            continue;
          }
          inQuote = null;
        }
        continue;
      }
      if (ch === "'" || ch === '"') {
        inQuote = ch;
        continue;
      }
      if (ch === '(') depth++;
      else if (ch === ')') {
        depth--;
        if (depth === 0 && i < inner.length - 1) {
          wrapsWhole = false;
          break;
        }
      }
    }
    if (inQuote || depth !== 0) return null;
    if (wrapsWhole) inner = inner.slice(1, -1).trim();
  }
  if (!inner) return '()';

  const segments: string[] = [];
  let depth = 0;
  let inQuote: "'" | '"' | null = null;
  let current = '';
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i];
    if (inQuote) {
      current += ch;
      if (ch === inQuote) {
        if (inner[i + 1] === inQuote) {
          current += inner[++i];
          continue;
        }
        inQuote = null;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      inQuote = ch;
      current += ch;
      continue;
    }
    if (ch === ';' || (ch === '-' && inner[i + 1] === '-') || (ch === '/' && inner[i + 1] === '*')) {
      return null;
    }
    if (ch === '(') depth++;
    else if (ch === ')') {
      if (depth === 0) return null;
      depth--;
    } else if (ch === ',' && depth === 0) {
      segments.push(current.trim());
      current = '';
      continue;
    }
    current += ch;
  }
  if (inQuote || depth !== 0) return null;
  segments.push(current.trim());

  const argTypes: string[] = [];
  for (const rawSeg of segments) {
    if (!rawSeg) return null;

    // Strip optional top-level DEFAULT / = clause.
    let seg = rawSeg;
    let d = 0;
    let q: "'" | '"' | null = null;
    for (let i = 0; i < rawSeg.length; i++) {
      const ch = rawSeg[i];
      if (q) {
        if (ch === q) {
          if (rawSeg[i + 1] === q) {
            i++;
            continue;
          }
          q = null;
        }
        continue;
      }
      if (ch === "'" || ch === '"') {
        q = ch;
        continue;
      }
      if (ch === '(') d++;
      else if (ch === ')') d = Math.max(0, d - 1);
      else if (d === 0) {
        if (ch === '=') {
          seg = rawSeg.slice(0, i).trim();
          break;
        }
        if (i > 0 && /\s/.test(ch) && /^\s+DEFAULT\b/i.test(rawSeg.slice(i))) {
          seg = rawSeg.slice(0, i).trim();
          break;
        }
      }
    }
    if (!seg) return null;

    let mode: 'IN' | 'OUT' | 'INOUT' | 'VARIADIC' = 'IN';
    const modeMatch = seg.match(/^(INOUT|IN|OUT|VARIADIC)\s+([\s\S]+)$/i);
    if (modeMatch) {
      mode = modeMatch[1].toUpperCase() as 'IN' | 'OUT' | 'INOUT' | 'VARIADIC';
      seg = modeMatch[2].trim();
    }

    const atoms = parsePgParamAtoms(seg);
    if (!atoms || atoms.length === 0) return null;

    let typeSql: string | null = null;
    if (atoms.length === 1) {
      typeSql = formatSinglePgAtom(atoms[0]);
    } else {
      typeSql = formatMultiWordPgType(atoms);
      if (!typeSql && atoms[0].identParts.length === 1 && !atoms[0].modifier && !atoms[0].arraySuffix) {
        const rest = atoms.slice(1);
        typeSql = rest.length === 1 ? formatSinglePgAtom(rest[0]) : formatMultiWordPgType(rest);
      }
    }
    if (!typeSql) return null;

    if (mode === 'OUT') {
      // OUT parameters are excluded from PostgreSQL function identity,
      // while PostgreSQL 14+ procedures include OUT parameters in their signature.
      if (kind === 'procedure') {
        argTypes.push(`OUT ${typeSql}`);
      }
      continue;
    }

    argTypes.push(typeSql);
  }

  return `(${argTypes.join(', ')})`;
}

/**
 * Resolve the DROP object kind for a routine. Only BigQuery uses `DROP TABLE FUNCTION`
 * for table-valued functions; Databricks and other engines use `DROP FUNCTION`.
 */
export function resolveRoutineDropKind(
  engine: string | undefined,
  routine: { kind: 'function' | 'procedure'; returnType?: string },
): DropObjectKind {
  if (routine.kind === 'procedure') return 'procedure';
  if (engine === 'bigquery' && /^TABLE\b/i.test((routine.returnType ?? '').trim())) {
    return 'table_function';
  }
  return 'function';
}

/** Determine whether the UI should expose Drop Object for this routine entry. */
export function canDropRoutineObject(
  engine: string | undefined,
  routine: { kind: 'function' | 'procedure'; arguments?: string } | null | undefined,
): boolean {
  if (engine === 'snowflake') {
    return formatSnowflakeRoutineDropSignature(routine?.arguments) !== null;
  }
  if (engine === 'trino' || engine === 'prestosql') {
    return formatTrinoRoutineDropSignature(routine?.arguments) !== null;
  }
  if (engine && resolveEngineFamily(engine as DatabaseEngineId) === 'postgres') {
    return formatPostgresRoutineDropSignature(routine?.arguments, routine?.kind) !== null;
  }
  return true;
}

/**
 * Shared engine-aware DROP DDL builder used by both confirmation previews and
 * driver execution so preview SQL and executed SQL never drift.
 */
export function buildEngineDropObjectSql(opts: {
  dialect: SqlDialect;
  engine?: string;
  db: string;
  schema: string;
  name: string;
  kind: DropObjectKind;
  cascade?: boolean;
  tableName?: string;
  routineSignature?: string;
}): string {
  const { dialect, engine, db, schema, name, kind, cascade = false, tableName, routineSignature } = opts;
  const isRoutineKind =
    kind === 'function' || kind === 'table_function' || kind === 'procedure' || kind === 'routine';

  if (engine === 'bigquery' || engine === 'databricks') {
    const qName = [db, schema, name]
      .filter(Boolean)
      .map((part) => quoteIdent(part, 'mysql'))
      .join('.');
    const qSimple = quoteIdent(name, 'mysql');
    switch (kind) {
      case 'table':
        return `DROP TABLE IF EXISTS ${qName};`;
      case 'view':
        return `DROP VIEW IF EXISTS ${qName};`;
      case 'materialized_view':
        return `DROP MATERIALIZED VIEW IF EXISTS ${qName};`;
      case 'table_function':
        return engine === 'bigquery'
          ? `DROP TABLE FUNCTION IF EXISTS ${qName};`
          : `DROP FUNCTION IF EXISTS ${qName};`;
      case 'function':
      case 'routine':
        return `DROP FUNCTION IF EXISTS ${qName};`;
      case 'procedure':
        return `DROP PROCEDURE IF EXISTS ${qName};`;
      case 'database':
        return `DROP DATABASE IF EXISTS ${qSimple};`;
      case 'schema': {
        const qSchema = db && db !== name ? `${quoteIdent(db, 'mysql')}.${qSimple}` : qSimple;
        return `DROP SCHEMA IF EXISTS ${qSchema};`;
      }
      case 'index':
        return `DROP INDEX IF EXISTS ${qName};`;
      case 'trigger':
        return `DROP TRIGGER IF EXISTS ${qName};`;
      case 'sequence':
        return `DROP SEQUENCE IF EXISTS ${qName};`;
      case 'event':
        return `DROP EVENT IF EXISTS ${qName};`;
      case 'extension':
        return `DROP EXTENSION IF EXISTS ${qSimple};`;
      case 'synonym':
        return `DROP SYNONYM IF EXISTS ${qName};`;
      case 'custom_type':
        return `DROP TYPE IF EXISTS ${qName};`;
    }
  }

  let formattedSig: string | undefined;
  if (engine === 'snowflake' && isRoutineKind) {
    const sig = formatSnowflakeRoutineDropSignature(routineSignature);
    if (!sig) {
      throw new Error('Dropping a Snowflake routine requires a valid parenthesized argument-type signature.');
    }
    formattedSig = sig;
  } else if ((engine === 'trino' || engine === 'prestosql') && isRoutineKind) {
    const sig = formatTrinoRoutineDropSignature(routineSignature);
    if (!sig) {
      throw new Error('Dropping a Trino/PrestoSQL routine requires a valid argument-type signature.');
    }
    formattedSig = sig;
  } else if (isRoutineKind && isPostgresRoutineEngine(dialect, engine)) {
    const sig = formatPostgresRoutineDropSignature(
      routineSignature,
      kind === 'procedure' ? 'procedure' : 'function',
    );
    if (!sig) {
      throw new Error('Dropping a PostgreSQL routine requires a valid argument-type signature.');
    }
    formattedSig = sig;
  }

  return buildDropObjectSql(dialect, db, schema, name, kind, cascade, tableName, formattedSig);
}

function quoteSnowflakeString(text: string): string {
  return (
    "'" +
    text
      .replaceAll('\\', '\\\\')
      .replaceAll("'", "\\'")
      .replaceAll('\n', '\\n')
      .replaceAll('\r', '\\r')
      .replaceAll('\t', '\\t') +
    "'"
  );
}

function formatRoutineArgLiteral(
  raw: string | undefined,
  dataType: string,
  dialect: SqlDialect,
  engine?: string,
): string {
  if (raw === undefined || raw.trim() === '' || /^null$/i.test(raw.trim())) return 'NULL';
  const trimmed = raw.trim();
  const upper = dataType.trim().toUpperCase();
  if (/^(BOOL|BOOLEAN|BIT)\b/.test(upper)) {
    return quoteSqlLiteral(trimmed === '1' || /^true$/i.test(trimmed), dialect);
  }
  if (NUMERIC_TYPE_RE.test(upper) && EXACT_NUMERIC_LITERAL_RE.test(trimmed)) {
    if (engine === 'bigquery') {
      if (/^(?:BIGNUMERIC|BIGDECIMAL)\b/.test(upper)) {
        return `BIGNUMERIC '${trimmed}'`;
      }
      if (/^(?:NUMERIC|DECIMAL)\b/.test(upper)) {
        return `NUMERIC '${trimmed}'`;
      }
    }
    return trimmed;
  }
  if (engine === 'snowflake') {
    return quoteSnowflakeString(trimmed);
  }
  return quoteSqlLiteral(trimmed, dialect);
}

const HTTP_SQL_EXECUTABLE_ROUTINE_ENGINES = new Set([
  'bigquery',
  'databricks',
  'snowflake',
  'trino',
  'prestosql',
]);

/** Determine whether buildRoutineExecutionSql can generate a valid call for this engine and routine metadata. */
export function canGenerateRoutineExecutionSql(opts: {
  family?: string;
  engine?: string;
  kind: 'function' | 'procedure';
  argumentsText?: string;
  returnType?: string;
  params?: readonly ParsedRoutineParam[];
}): boolean {
  if (opts.family !== 'http_sql') return true;
  if (opts.argumentsText === undefined) return false;
  if (!opts.engine || !HTTP_SQL_EXECUTABLE_ROUTINE_ENGINES.has(opts.engine)) return false;
  if (opts.params?.some((p) => p.mode !== 'IN')) return false;
  if (opts.engine === 'trino' || opts.engine === 'prestosql') {
    if (/^TABLE\b/i.test((opts.returnType ?? '').trim())) {
      return false;
    }
    const effectiveParams = opts.params ?? parseRoutineParameters(opts.argumentsText, 'trino');
    if (effectiveParams.some((p) => !TRINO_SIMPLE_SCALAR_TYPE_RE.test(p.dataType.trim()))) {
      return false;
    }
  }
  if (opts.engine === 'snowflake') {
    if (formatSnowflakeRoutineDropSignature(opts.argumentsText) === null) {
      return false;
    }
    const effectiveParams = opts.params ?? parseRoutineParameters(opts.argumentsText, 'postgres', 'snowflake');
    if (effectiveParams.some((p) => p.mode !== 'IN' || !SNOWFLAKE_SIMPLE_SCALAR_TYPE_RE.test(p.dataType.trim()))) {
      return false;
    }
  }
  if (opts.engine === 'bigquery') {
    const effectiveParams = opts.params ?? parseRoutineParameters(opts.argumentsText, 'postgres', 'bigquery');
    if (effectiveParams.some((p) => p.mode !== 'IN' || !BIGQUERY_SIMPLE_SCALAR_TYPE_RE.test(p.dataType.trim()))) {
      return false;
    }
  }
  if (opts.engine === 'databricks') {
    const effectiveParams = opts.params ?? parseRoutineParameters(opts.argumentsText, 'postgres', 'databricks');
    if (effectiveParams.some((p) => p.mode !== 'IN' || !DATABRICKS_SIMPLE_SCALAR_TYPE_RE.test(p.dataType.trim()))) {
      return false;
    }
  }
  return true;
}

/**
 * Generate dialect-aware executable SQL for invoking a Function or Stored Procedure
 * with IN / OUT / INOUT parameter bindings.
 */
export function buildRoutineExecutionSql(opts: {
  dialect: SqlDialect;
  engine?: string;
  db: string;
  schema: string;
  name: string;
  kind: 'function' | 'procedure';
  returnType?: string;
  params: readonly ParsedRoutineParam[];
  values: Record<string, string>;
}): string {
  const { dialect, engine, db, schema, name, kind, returnType, params, values } = opts;

  if (engine === 'bigquery' || engine === 'databricks') {
    const qName = [db, schema, name]
      .filter(Boolean)
      .map((part) => quoteIdent(part, 'mysql'))
      .join('.');
    const argExprs = params
      .filter((p) => p.mode === 'IN')
      .map((p) => formatRoutineArgLiteral(values[p.name], p.dataType, 'mysql', engine));
    if (kind === 'procedure') return `CALL ${qName}(${argExprs.join(', ')});`;
    if (/^TABLE\b/i.test((returnType ?? '').trim())) {
      return `SELECT * FROM ${qName}(${argExprs.join(', ')});`;
    }
    return `SELECT ${qName}(${argExprs.join(', ')}) AS result;`;
  }

  if (engine === 'snowflake') {
    const qName = [db, schema, name]
      .filter(Boolean)
      .map((part) => quoteIdent(part, 'postgres'))
      .join('.');
    const argExprs = params
      .filter((p) => p.mode === 'IN')
      .map((p) => {
        const lit = formatRoutineArgLiteral(values[p.name], p.dataType, 'postgres', engine);
        const typeName = p.dataType.trim();
        return SNOWFLAKE_SIMPLE_SCALAR_TYPE_RE.test(typeName) ? `CAST(${lit} AS ${typeName})` : lit;
      });
    if (kind === 'procedure') return `CALL ${qName}(${argExprs.join(', ')});`;
    if (/^TABLE\b/i.test((returnType ?? '').trim())) {
      return `SELECT * FROM TABLE(${qName}(${argExprs.join(', ')}));`;
    }
    return `SELECT ${qName}(${argExprs.join(', ')}) AS result;`;
  }

  if (engine === 'trino' || engine === 'prestosql') {
    const qName = [db, schema, name]
      .filter(Boolean)
      .map((part) => quoteIdent(part, 'trino'))
      .join('.');
    const argExprs = params
      .filter((p) => p.mode === 'IN')
      .map((p) => {
        const lit = formatRoutineArgLiteral(values[p.name], p.dataType, 'trino', engine);
        const typeName = p.dataType.trim();
        return TRINO_SIMPLE_SCALAR_TYPE_RE.test(typeName) ? `CAST(${lit} AS ${typeName})` : lit;
      });
    if (kind === 'procedure') return `CALL ${qName}(${argExprs.join(', ')});`;
    return `SELECT ${qName}(${argExprs.join(', ')}) AS result;`;
  }

  const qName = qualifiedTableName(db, schema, name, dialect);

  if (dialect === 'mysql') {
    const preStmts: string[] = [];
    const argExprs: string[] = [];
    const outVars: Array<{ varName: string; alias: string }> = [];
    let outIdx = 0;

    for (const p of params) {
      if (p.mode === 'OUT' || p.mode === 'INOUT') {
        outIdx++;
        const varName = `@ndb_output_${outIdx}`;
        if (p.mode === 'INOUT') {
          preStmts.push(`SET ${varName} = ${formatRoutineArgLiteral(values[p.name], p.dataType, 'mysql', engine)};`);
        } else {
          preStmts.push(`SET ${varName} = NULL;`);
        }
        argExprs.push(varName);
        outVars.push({ varName, alias: p.name });
      } else {
        argExprs.push(formatRoutineArgLiteral(values[p.name], p.dataType, 'mysql', engine));
      }
    }

    if (kind === 'procedure') {
      const lines = [...preStmts, `CALL ${qName}(${argExprs.join(', ')});`];
      if (outVars.length > 0) {
        const sel = outVars.map((v) => `${v.varName} AS ${quoteIdent(v.alias, 'mysql')}`).join(', ');
        lines.push(`SELECT ${sel};`);
      }
      return lines.join('\n');
    }
    return `SELECT ${qName}(${argExprs.join(', ')}) AS result;`;
  }

  if (dialect === 'mssql') {
    const preStmts: string[] = [];
    const argExprs: string[] = [];
    const outVars: Array<{ varName: string; alias: string }> = [];
    let outIdx = 0;

    for (const p of params) {
      const pName = p.name.startsWith('@') ? p.name : `@${p.name}`;
      if (p.mode === 'OUT' || p.mode === 'INOUT') {
        outIdx++;
        const varName = `@ndb_output_${outIdx}`;
        preStmts.push(`DECLARE ${varName} ${p.dataType || 'NVARCHAR(MAX)'};`);
        if (p.mode === 'INOUT') {
          preStmts.push(`SET ${varName} = ${formatRoutineArgLiteral(values[p.name], p.dataType, 'mssql', engine)};`);
        }
        argExprs.push(`${pName} = ${varName} OUTPUT`);
        outVars.push({ varName, alias: p.name.replace(/^@/, '') });
      } else {
        const lit = formatRoutineArgLiteral(values[p.name], p.dataType, 'mssql', engine);
        argExprs.push(kind === 'procedure' ? `${pName} = ${lit}` : lit);
      }
    }

    if (kind === 'procedure') {
      const lines = [...preStmts, `EXEC ${qName}${argExprs.length ? ' ' + argExprs.join(', ') : ''};`];
      if (outVars.length > 0) {
        const sel = outVars.map((v) => `${v.varName} AS ${quoteIdent(v.alias, 'mssql')}`).join(', ');
        lines.push(`SELECT ${sel};`);
      }
      return lines.join('\n');
    }
    return `SELECT ${qName}(${argExprs.join(', ')}) AS result;`;
  }

  // PostgreSQL & standard SQL
  const argExprs = params
    .filter((p) => p.mode !== 'OUT' || kind === 'procedure')
    .map((p) => {
      if (p.mode === 'OUT') return 'NULL';
      return formatRoutineArgLiteral(values[p.name], p.dataType, dialect, engine);
    });
  if (kind === 'procedure') {
    return `CALL ${qName}(${argExprs.join(', ')});`;
  }
  return `SELECT * FROM ${qName}(${argExprs.join(', ')});`;
}

export function buildSequenceAlterSql(opts: {
  dialect: SqlDialect;
  db: string;
  schema: string;
  name: string;
  restartWith?: string;
  increment?: string;
  minValue?: string;
  maxValue?: string;
  cycle?: boolean;
}): string {
  const qName = qualifiedTableName(opts.db, opts.schema, opts.name, opts.dialect);
  const clauses: string[] = [];
  if (opts.increment && /^-?\d+$/.test(opts.increment.trim())) {
    clauses.push(`INCREMENT BY ${opts.increment.trim()}`);
  }
  if (opts.minValue && /^-?\d+$/.test(opts.minValue.trim())) {
    clauses.push(`MINVALUE ${opts.minValue.trim()}`);
  }
  if (opts.maxValue && /^-?\d+$/.test(opts.maxValue.trim())) {
    clauses.push(`MAXVALUE ${opts.maxValue.trim()}`);
  }
  if (opts.restartWith && /^-?\d+$/.test(opts.restartWith.trim())) {
    clauses.push(`RESTART WITH ${opts.restartWith.trim()}`);
  }
  if (opts.cycle === true) clauses.push('CYCLE');
  else if (opts.cycle === false) clauses.push('NO CYCLE');
  if (clauses.length === 0) clauses.push('RESTART');
  return `ALTER SEQUENCE ${qName} ${clauses.join(' ')};`;
}

export function buildMysqlEventToggleSql(db: string, name: string, enable: boolean): string {
  const qName = qualifiedTableName(db, db, name, 'mysql');
  return `ALTER EVENT ${qName} ${enable ? 'ENABLE' : 'DISABLE'};`;
}

export function buildTriggerToggleSql(opts: {
  dialect: SqlDialect;
  db: string;
  schema: string;
  tableName: string;
  triggerName: string;
  enable: boolean;
}): string {
  const { dialect, db, schema, tableName, triggerName, enable } = opts;
  const qTable = qualifiedTableName(db, schema, tableName, dialect);
  const qTrigger = quoteIdent(triggerName, dialect);
  if (dialect === 'mssql') {
    return `${enable ? 'ENABLE' : 'DISABLE'} TRIGGER ${qTrigger} ON ${qTable};`;
  }
  return `ALTER TABLE ${qTable} ${enable ? 'ENABLE' : 'DISABLE'} TRIGGER ${qTrigger};`;
}

export function buildRefreshMaterializedViewSql(opts: {
  dialect: SqlDialect;
  db: string;
  schema: string;
  name: string;
  concurrently?: boolean;
}): string {
  const qName = qualifiedTableName(opts.db, opts.schema, opts.name, opts.dialect);
  if (opts.dialect === 'postgres') {
    return `REFRESH MATERIALIZED VIEW ${opts.concurrently ? 'CONCURRENTLY ' : ''}${qName};`;
  }
  if (opts.dialect === 'clickhouse') {
    return `SYSTEM REFRESH VIEW ${qName};`;
  }
  return `REFRESH MATERIALIZED VIEW ${qName};`;
}

export function buildCreateDatabaseSql(opts: {
  dialect: SqlDialect;
  name: string;
  charset?: string;
  collation?: string;
  owner?: string;
}): string {
  const qName = quoteIdent(opts.name, opts.dialect);
  if (opts.dialect === 'mysql') {
    const parts = [`CREATE DATABASE ${qName}`];
    if (opts.charset) parts.push(`CHARACTER SET ${opts.charset.replace(/[^a-zA-Z0-9_]/g, '')}`);
    if (opts.collation) parts.push(`COLLATE ${opts.collation.replace(/[^a-zA-Z0-9_]/g, '')}`);
    return `${parts.join(' ')};`;
  }
  if (opts.dialect === 'postgres') {
    const parts = [`CREATE DATABASE ${qName}`];
    if (opts.owner) parts.push(`OWNER ${quoteIdent(opts.owner, 'postgres')}`);
    if (opts.charset) parts.push(`ENCODING '${opts.charset.replaceAll("'", "''")}'`);
    return `${parts.join(' ')};`;
  }
  return `CREATE DATABASE ${qName};`;
}

export function buildCreateSchemaSql(opts: {
  dialect: SqlDialect;
  name: string;
  owner?: string;
}): string {
  const qName = quoteIdent(opts.name, opts.dialect);
  if (opts.dialect === 'postgres' && opts.owner) {
    return `CREATE SCHEMA ${qName} AUTHORIZATION ${quoteIdent(opts.owner, 'postgres')};`;
  }
  return `CREATE SCHEMA ${qName};`;
}
