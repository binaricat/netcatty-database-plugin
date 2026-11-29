/**
 * Dialect-aware SQL statement splitter.
 * Handles single-quoted strings, double-quoted / backtick / bracket identifiers,
 * PostgreSQL dollar-quoted strings ($tag$...$tag$), MySQL backslash escapes & # comments,
 * -- line comments, and /* ... *\/ block comments (including nested block comments in PG).
 */

import type { SqlDialect } from '../drivers/types';

export interface SplitSqlStatement {
  sql: string;
  startOffset: number;
  endOffset: number;
  startLine: number;
  endLine: number;
}

export interface SplitSqlOptions {
  backslashEscapeSingleQuotes?: boolean;
  backslashEscapeDoubleQuotes?: boolean;
  hashComments?: boolean;
  dollarQuotes?: boolean;
}

function matchDollarTag(sql: string, index: number): string | null {
  if (sql[index] !== '$') return null;
  let i = index + 1;
  if (i < sql.length && sql[i] === '$') return '$$';
  if (i >= sql.length || !/[A-Za-z_\x80-\xff]/.test(sql[i])) return null;
  i++;
  while (i < sql.length && /[A-Za-z0-9_\x80-\xff]/.test(sql[i])) i++;
  if (i < sql.length && sql[i] === '$') {
    return sql.slice(index, i + 1);
  }
  return null;
}

function lineNumberAt(sql: string, offset: number): number {
  let line = 1;
  for (let i = 0; i < offset && i < sql.length; i++) {
    if (sql.charCodeAt(i) === 10) line++;
  }
  return line;
}

export function splitSqlStatements(
  sql: string,
  dialect: SqlDialect = 'postgres',
  options?: SplitSqlOptions,
): SplitSqlStatement[] {
  const hashComments = options?.hashComments ?? dialect === 'mysql';
  const backslashEscapeSingleQuotes =
    options?.backslashEscapeSingleQuotes ?? (dialect === 'mysql' || dialect === 'clickhouse');
  const backslashEscapeDoubleQuotes = options?.backslashEscapeDoubleQuotes ?? dialect === 'mysql';
  const dollarQuotes = options?.dollarQuotes ?? dialect === 'postgres';
  const results: SplitSqlStatement[] = [];
  const len = sql.length;
  let stmtStart = 0;
  let hasCodeToken = false;
  let i = 0;
  let sqliteHeader: string[] = [];
  let sqliteTrigger = false;
  let sqliteTriggerBody = false;
  let sqliteTriggerStmtStart = false;
  let sqlitePrevDot = false;

  const pushSegment = (endIdx: number) => {
    const raw = sql.slice(stmtStart, endIdx);
    const trimmed = raw.trim();
    if (trimmed.length > 0 && hasCodeToken) {
      const leadTrim = raw.length - raw.trimStart().length;
      const trailTrim = raw.length - raw.trimEnd().length;
      const startOffset = stmtStart + leadTrim;
      const endOffset = endIdx - trailTrim;
      results.push({
        sql: trimmed,
        startOffset,
        endOffset,
        startLine: lineNumberAt(sql, startOffset),
        endLine: lineNumberAt(sql, Math.max(startOffset, endOffset - 1)),
      });
    }
    stmtStart = endIdx + 1;
    hasCodeToken = false;
    sqliteHeader = [];
    sqliteTrigger = false;
    sqliteTriggerBody = false;
    sqliteTriggerStmtStart = false;
    sqlitePrevDot = false;
  };

  while (i < len) {
    const ch = sql[i];
    const next = i + 1 < len ? sql[i + 1] : '';

    // Whitespace
    if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n') {
      i++;
      continue;
    }

    // Line comment: --
    if (ch === '-' && next === '-') {
      i += 2;
      while (i < len && sql[i] !== '\n') i++;
      continue;
    }

    // MySQL / BigQuery # line comment
    if (ch === '#' && hashComments) {
      i++;
      while (i < len && sql[i] !== '\n') i++;
      continue;
    }

    // Block comment: /* ... */ (supports nesting in PostgreSQL)
    if (ch === '/' && next === '*') {
      i += 2;
      let depth = 1;
      while (i < len && depth > 0) {
        if (dialect === 'postgres' && sql[i] === '/' && sql[i + 1] === '*') {
          depth++;
          i += 2;
        } else if (sql[i] === '*' && sql[i + 1] === '/') {
          depth--;
          i += 2;
        } else {
          i++;
        }
      }
      continue;
    }

    // Single-quoted string literal
    if (ch === "'") {
      hasCodeToken = true;
      sqliteTriggerStmtStart = false;
      sqlitePrevDot = false;
      i++;
      while (i < len) {
        if (backslashEscapeSingleQuotes && sql[i] === '\\') {
          i += 2;
          continue;
        }
        if (sql[i] === "'") {
          if (sql[i + 1] === "'") {
            i += 2;
            continue;
          }
          i++;
          break;
        }
        i++;
      }
      continue;
    }

    // Double-quoted identifier / string
    if (ch === '"') {
      hasCodeToken = true;
      sqliteTriggerStmtStart = false;
      sqlitePrevDot = false;
      i++;
      while (i < len) {
        if (backslashEscapeDoubleQuotes && sql[i] === '\\') {
          i += 2;
          continue;
        }
        if (sql[i] === '"') {
          if (sql[i + 1] === '"') {
            i += 2;
            continue;
          }
          i++;
          break;
        }
        i++;
      }
      continue;
    }

    // Backtick-quoted identifier (MySQL / ClickHouse / SQLite)
    if (ch === '`' && dialect !== 'postgres') {
      hasCodeToken = true;
      sqliteTriggerStmtStart = false;
      sqlitePrevDot = false;
      i++;
      while (i < len) {
        if (sql[i] === '`') {
          if (sql[i + 1] === '`') {
            i += 2;
            continue;
          }
          i++;
          break;
        }
        i++;
      }
      continue;
    }

    // Bracket-quoted identifier (SQLite)
    if (ch === '[' && dialect === 'sqlite') {
      hasCodeToken = true;
      sqliteTriggerStmtStart = false;
      sqlitePrevDot = false;
      i++;
      while (i < len && sql[i] !== ']') i++;
      if (i < len) i++;
      continue;
    }

    // PostgreSQL / Snowflake dollar-quoted string ($tag$...$tag$)
    if (ch === '$' && dollarQuotes) {
      const tag = matchDollarTag(sql, i);
      if (tag) {
        hasCodeToken = true;
        i += tag.length;
        const closeIdx = sql.indexOf(tag, i);
        if (closeIdx < 0) {
          i = len;
        } else {
          i = closeIdx + tag.length;
        }
        continue;
      }
    }

    // SQLite trigger bodies contain statements separated by semicolons. The closing
    // END only appears at a trigger statement boundary (after BEGIN or ';'), never
    // inside a statement (such as a CASE ... END expression or an identifier named end).
    if (dialect === 'sqlite' && /[A-Za-z_]/.test(ch)) {
      const start = i++;
      while (i < len && /[A-Za-z0-9_$]/.test(sql[i])) i++;
      const word = sql.slice(start, i).toUpperCase();
      if (sqliteHeader.length < 3) sqliteHeader.push(word);
      if (sqliteHeader[0] === 'CREATE' &&
        (sqliteHeader[1] === 'TRIGGER' ||
          (['TEMP', 'TEMPORARY'].includes(sqliteHeader[1]) && sqliteHeader[2] === 'TRIGGER'))) sqliteTrigger = true;
      if (sqliteTrigger && !sqliteTriggerBody && !sqlitePrevDot && word === 'BEGIN') {
        sqliteTriggerBody = true;
        sqliteTriggerStmtStart = true;
      } else if (sqliteTriggerBody && sqliteTriggerStmtStart && word === 'END') {
        sqliteTriggerBody = false;
        sqliteTrigger = false;
        sqliteTriggerStmtStart = false;
      } else if (sqliteTriggerBody) {
        sqliteTriggerStmtStart = false;
      }
      sqlitePrevDot = false;
      hasCodeToken = true;
      continue;
    }

    // Statement terminator
    if (ch === ';') {
      if (!sqliteTriggerBody) pushSegment(i);
      else sqliteTriggerStmtStart = true;
      sqlitePrevDot = false;
      i++;
      continue;
    }

    hasCodeToken = true;
    if (sqliteTriggerBody) sqliteTriggerStmtStart = false;
    sqlitePrevDot = ch === '.';
    i++;
  }

  if (stmtStart < len) {
    pushSegment(len);
  }

  return results;
}

export function statementAtOffset(
  sql: string,
  offset: number,
  dialect: SqlDialect = 'postgres',
): SplitSqlStatement | null {
  const stmts = splitSqlStatements(sql, dialect);
  if (stmts.length === 0) return null;
  for (const s of stmts) {
    if (offset >= s.startOffset && offset <= s.endOffset + 1) {
      return s;
    }
  }
  // If cursor is after the last statement or between statements, pick closest preceding
  let best = stmts[0];
  for (const s of stmts) {
    if (s.startOffset <= offset) best = s;
  }
  return best;
}
