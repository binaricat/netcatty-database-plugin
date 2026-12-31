import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { renderSemantic } from './_semanticTestHelper';
import { SqlPreview } from '../src/SqlPreview';
test('SQL preview highlights tokens while escaping hostile text with no editable controls', () => {
  const r = renderSemantic(React.createElement(SqlPreview, { sql: `SELECT '<img src=x onerror=alert(1)>' AS label; -- note`, label: 'Reviewed SQL' }));
  assert.match(r.text, /SELECT/);
  assert.match(r.text, /<img src=x onerror=alert\(1\)>/);
  assert.match(r.text, /-- note/);
  assert.equal(r.findAll('Textarea').length, 0);
  assert.equal(r.findAll('Input').length, 0);
  assert.equal(r.findAll('Image').length, 0);
});
test('generated multi-column DELETE still highlights beyond the editor token budget', () => {
  const sql = 'DELETE FROM "notes" WHERE "id" COLLATE BINARY IS ? AND "title" COLLATE BINARY IS ? AND "status" COLLATE BINARY IS ?;';
  const r = renderSemantic(React.createElement(SqlPreview, { sql, label: 'Reviewed SQL' }));
  assert.match(r.text, /DELETE/);
  assert.match(r.text, /"notes"/);
  assert.equal(r.findAll('Text').filter((n) => n.props.tone === 'primary').length >= 6, true);
});
test('reviewed DDL highlights ALTER ADD COLUMN and scalar types without reinterpreting quoted names', () => {
  const sql = 'ALTER TABLE "customers" ADD COLUMN "nickname" TEXT;';
  const r = renderSemantic(React.createElement(SqlPreview, { sql, label: 'Reviewed SQL' }));
  for (const word of ['ALTER', 'TABLE', 'ADD', 'COLUMN', 'TEXT']) assert.ok(r.text.includes(word));
  assert.ok(r.text.includes('"nickname"'));
});
