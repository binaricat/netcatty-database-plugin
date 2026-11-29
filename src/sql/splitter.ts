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
  dollarQuotes?: boolean | 'double';
  proceduralBeginEnd?: boolean;
}

const IDENT_CHAR_RE = /[A-Za-z0-9_$\x80-\uffff]/;

function matchDollarTag(sql: string, index: number, mode: true | 'double'): string | null {
  if (sql[index] !== '$') return null;
  if (index > 0 && IDENT_CHAR_RE.test(sql[index - 1])) return null;
  let i = index + 1;
  if (i < sql.length && sql[i] === '$') return '$$';
  if (mode === 'double') return null;
  if (i >= sql.length || !/[A-Za-z_\x80-\xff]/.test(sql[i])) return null;
  i++;
  while (i < sql.length && /[A-Za-z0-9_\x80-\xff]/.test(sql[i])) i++;
  if (i < sql.length && sql[i] === '$') {
    return sql.slice(index, i + 1);
  }
  return null;
}

function peekNextWord(
  sql: string,
  fromIdx: number,
  hashComments: boolean,
  dialect: SqlDialect,
): { word: string; endIdx: number } | null {
  const len = sql.length;
  let i = fromIdx;
  while (i < len) {
    const ch = sql[i];
    if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n') {
      i++;
      continue;
    }
    if (ch === '-' && sql[i + 1] === '-') {
      i += 2;
      while (i < len && sql[i] !== '\n') i++;
      continue;
    }
    if (ch === '#' && hashComments) {
      i++;
      while (i < len && sql[i] !== '\n') i++;
      continue;
    }
    if (ch === '/' && sql[i + 1] === '*') {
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
    break;
  }
  if (i >= len || !/[A-Za-z_]/.test(sql[i])) return null;
  const start = i++;
  while (i < len && /[A-Za-z0-9_$]/.test(sql[i])) i++;
  return { word: sql.slice(start, i).toUpperCase(), endIdx: i };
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
  const proceduralBeginEnd = options?.proceduralBeginEnd ?? false;
  const results: SplitSqlStatement[] = [];
  const len = sql.length;
  let stmtStart = 0;
  let hasCodeToken = false;
  let i = 0;
  let sqliteHeader: string[] = [];
  let sqliteTrigger = false;
  let sqliteTriggerBody = false;
  let sqliteTriggerStmtStart = false;
  let prevDot = false;
  let beginBlockDepth = 0;
  let caseExprDepth = 0;
  let bqHeader: string[] = [];
  let bqCreateProc = false;
  let procStmtStart = true;
  let procParenDepth = 0;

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
    prevDot = false;
    beginBlockDepth = 0;
    caseExprDepth = 0;
    bqHeader = [];
    bqCreateProc = false;
    procStmtStart = true;
    procParenDepth = 0;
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
      procStmtStart = false;
      prevDot = false;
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
      procStmtStart = false;
      prevDot = false;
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
      procStmtStart = false;
      prevDot = false;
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
      procStmtStart = false;
      prevDot = false;
      i++;
      while (i < len && sql[i] !== ']') i++;
      if (i < len) i++;
      continue;
    }

    // PostgreSQL / Snowflake dollar-quoted string ($tag$...$tag$ or $$...$$)
    if (ch === '$' && dollarQuotes) {
      const tag = matchDollarTag(sql, i, dollarQuotes);
      if (tag) {
        hasCodeToken = true;
        procStmtStart = false;
        prevDot = false;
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
      if (sqliteTrigger && !sqliteTriggerBody && !prevDot && word === 'BEGIN') {
        sqliteTriggerBody = true;
        sqliteTriggerStmtStart = true;
      } else if (sqliteTriggerBody && sqliteTriggerStmtStart && word === 'END') {
        sqliteTriggerBody = false;
        sqliteTrigger = false;
        sqliteTriggerStmtStart = false;
      } else if (sqliteTriggerBody) {
        sqliteTriggerStmtStart = false;
      }
      prevDot = false;
      hasCodeToken = true;
      continue;
    }

    // BigQuery procedural BEGIN ... END blocks contain internal semicolons.
    if (proceduralBeginEnd && /[A-Za-z_]/.test(ch)) {
      const start = i++;
      while (i < len && /[A-Za-z0-9_$]/.test(sql[i])) i++;
      const word = sql.slice(start, i).toUpperCase();
      if (bqHeader.length < 5) {
        bqHeader.push(word);
        if (bqHeader[0] === 'CREATE' && word === 'PROCEDURE') {
          bqCreateProc = true;
        }
      }
      let nextProcStmtStart = false;
      if (!prevDot) {
        if (
          word === 'BEGIN' &&
          caseExprDepth === 0 &&
          (procStmtStart || (bqCreateProc && beginBlockDepth === 0 && procParenDepth === 0))
        ) {
          const nextWord = peekNextWord(sql, i, hashComments, dialect);
          if (nextWord?.word !== 'TRANSACTION') {
            beginBlockDepth++;
            nextProcStmtStart = true;
          }
        } else if (beginBlockDepth > 0 && word === 'CASE') {
          caseExprDepth++;
        } else if (beginBlockDepth > 0 && word === 'END') {
          const nextWord = peekNextWord(sql, i, hashComments, dialect);
          if (nextWord?.word === 'CASE') {
            i = nextWord.endIdx;
            if (caseExprDepth > 0) caseExprDepth--;
          } else if (nextWord && ['IF', 'LOOP', 'WHILE', 'FOR', 'REPEAT'].includes(nextWord.word)) {
            i = nextWord.endIdx;
          } else if (caseExprDepth > 0) {
            caseExprDepth--;
          } else if (procStmtStart) {
            beginBlockDepth--;
          }
        } else if (
          beginBlockDepth > 0 &&
          caseExprDepth === 0 &&
          (word === 'THEN' || word === 'ELSE' || word === 'DO' || word === 'LOOP' || word === 'REPEAT')
        ) {
          nextProcStmtStart = true;
        }
      }
      procStmtStart = nextProcStmtStart;
      prevDot = false;
      hasCodeToken = true;
      continue;
    }

    // Statement terminator
    if (ch === ';') {
      if (!sqliteTriggerBody && beginBlockDepth === 0) pushSegment(i);
      else {
        if (sqliteTriggerBody) sqliteTriggerStmtStart = true;
        if (beginBlockDepth > 0) procStmtStart = true;
      }
      prevDot = false;
      i++;
      continue;
    }

    hasCodeToken = true;
    if (sqliteTriggerBody) sqliteTriggerStmtStart = false;
    if (proceduralBeginEnd) {
      if (ch === '(') procParenDepth++;
      else if (ch === ')') procParenDepth = Math.max(0, procParenDepth - 1);
      procStmtStart = ch === ':' && procParenDepth === 0;
    }
    prevDot = ch === '.';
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
