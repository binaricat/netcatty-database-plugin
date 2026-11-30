import assert from 'node:assert/strict';
import test from 'node:test';
import { createUiTranslator } from '../src/ui/i18n';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { drivers, filterDrivers, driverById } from '../src/driverRegistry';
import { translator, type Message } from '../src/i18n';
import { defaultQuery, selectObject, buildPrompt } from '../src/domain';

test('domestic variants are typed, explicit and preserve distinct transports and catalog ownership', () => {
  const gauss = driverById('gaussdb');
  assert.equal(gauss.variants?.find(v => v.id === 'gaussdb-dws')?.defaultPort, 8000);
  assert.equal(gauss.variants?.find(v => v.id === 'gaussdb-mysql')?.wireFamily, 'mysql');
  assert.equal(gauss.variants?.some(v => (v.id as string) === 'gaussdb-native'), false);
  assert.equal(driverById('kingbase').variants?.find(v => v.id === 'kingbase-pg')?.metadata, 'sys');
  assert.equal(driverById('kingbase').variants?.some(v => (v.id as string) === 'kingbase-oracle'), false);
  assert.equal(driverById('highgo').variants?.some(v => (v.id as string) === 'highgo-secure'), false);
  assert.equal(driverById('vastbase').variants?.some(v => (v.id as string) === 'vastbase-g100-other' || (v.id as string) === 'vastbase-e100'), false);
  assert.equal(driverById('gbase8c').wireFamily, 'postgres');
  assert.equal(driverById('gbase8c').variants?.find(v => v.id === 'gbase-8c-pg')?.wireFamily, 'postgres');
  assert.equal(driverById('gbase8c').variants?.length, 1);
  const source = readFileSync('src/ui/components/ConnectionDrawer.tsx', 'utf8');
  assert.match(source, /Vendor compatibility is unverified/);
});

test('typed registry matches the shipped 76-live-engine contract with zero unpackaged profiles or variants', () => {
  assert.equal(drivers.length, 76);
  assert.equal(new Set(drivers.map(driver => driver.id)).size, drivers.length);
  for (const driver of drivers) {
    assert.notEqual((driver.wireFamily as string), 'unpackaged', `Unexpected unpackaged profile: ${driver.id}`);
    assert.notEqual((driver.qualification as string), 'catalog', `Unexpected catalog-only profile: ${driver.id}`);
    if ('variants' in driver) {
      for (const variant of driver.variants) {
        assert.notEqual((variant.wireFamily as string), 'unpackaged', `Unexpected unpackaged variant: ${driver.id}/${variant.id}`);
      }
    }
  }
  for (const removedId of [
    'dameng', 'oracle', 'firebird', 'duckdb', 'nebula', 'dm', 'exasol', 'yashandb',
    'xugu', 'oscar', 'sundb', 'gbase', 'gbase8a', 'gbase8s', 'db2', 'informix',
    'saphana', 'teradata', 'vertica', 'iris', 'cache', 'h2', 'h2-legacy', 'access',
    'hive', 'kyuubi', 'impala', 'spark', 'transwarp-inceptor', 'argo', 'ignite',
    'ignite3', 'spanner', 'rocketmq', 'dremio', 'jdbc', 'jdbcx',
  ]) {
    assert.equal(drivers.some(d => (d.id as string) === removedId), false, `Removed engine ${removedId} must not exist in registry`);
  }
  assert.equal(driverById('goldendb').wireFamily, 'mysql');
  assert.equal(driverById('goldendb').defaultPort, 3306);
  assert.equal(driverById('kingbase').defaultPort, 54321);
  assert.equal(driverById('gbase8c').wireFamily, 'postgres');
  assert.equal(driverById('neo4j').wireFamily, 'graph');
  assert.equal(driverById('neo4j').defaultPort, 7687);
  assert.equal(driverById('sqlserver').wireFamily, 'mssql');
  assert.equal(driverById('elasticsearch').wireFamily, 'search');
  assert.equal(driverById('qdrant').wireFamily, 'search');
  assert.equal(driverById('etcd').wireFamily, 'kv');
  assert.equal(driverById('cassandra').wireFamily, 'cql');
  assert.equal(driverById('rabbitmq').wireFamily, 'mq');
  assert.equal(driverById('kafka').wireFamily, 'mq');
  assert.equal(driverById('zookeeper').wireFamily, 'kv');
  assert.equal(filterDrivers('domestic', 'golden')[0].id, 'goldendb');
  assert.ok(filterDrivers('lightweight', '').length >= 3);
  assert.equal(filterDrivers('graph', 'neo4j')[0].id, 'neo4j');
  assert.equal(filterDrivers('analytics', 'unknown').length, 0);
  for (const driver of drivers) {
    assert.ok(driver.label.length > 0);
    assert.ok(driver.source.length);
    assert.ok(driver.icon, `Missing icon for driver ${driver.id}`);
    for (const theme of ['light', 'dark']) {
      assert.ok(readFileSync(`assets/icons/${driver.icon}-${theme}.png`).length);
    }
  }
});

test('connection copy is digitless in both languages, including legacy advanced diagnostics', () => {
  const source = readFileSync('src/ui/components/ConnectionDrawer.tsx', 'utf8');
  const keys = [...source.matchAll(/\bt\('([^']+)'/g)].map(match => match[1]);
  assert.ok(keys.length > 20, 'inspect the active connection form, not an empty compatibility export');
  for (const key of keys) for (const locale of ['en', 'zh-CN']) assert.doesNotMatch(createUiTranslator(locale)(key), /\p{N}/u, key);
  for (const key of ['Choose database', 'Configure connection', 'Available', 'Protocol alias', 'Driver not packaged'] as Message[]) for (const locale of ['en', 'zh-CN']) assert.doesNotMatch(translator(locale)(key), /\p{N}/u);
  assert.doesNotMatch(source, /Step \d|step-number|\['all', 'All databases', '\d'/);
});

test('engine rasters and sources match licensed ledger hashes and retain actual brand colors', () => {
  const ledger: Array<{ file: string; sourceFile: string; sha256: string; sourceSha256: string; license: string }> = JSON.parse(readFileSync('assets/brand-icon-ledger.json', 'utf8'));
  const hash = (file: string) => createHash('sha256').update(readFileSync(file)).digest('hex');
  for (const entry of ledger) {
    assert.equal(hash(entry.file), entry.sha256);
    assert.equal(hash(entry.sourceFile), entry.sourceSha256);
    assert.match(entry.license, /CC0|Apache|GPL/);
    const source = readFileSync(entry.sourceFile, 'utf8');
    assert.doesNotMatch(source, /currentColor|grayscale/);
    assert.match(source, /#[a-fA-F\d]{6}/);
  }
  const css = readFileSync('src/style.css', 'utf8');
  assert.match(css, /\.engine-mark,\.engine-icon,\.engine-fallback \{ border: 0; background: transparent; border-radius: 0; box-shadow: none; opacity: 1; filter: none;/);
});

test('queries quote identifiers by active engine and AI receives the actual dialect without execution', () => {
  assert.equal(selectObject('a`b', 'mysql'), 'SELECT * FROM `a``b`');
  assert.equal(selectObject('a"b', 'postgres'), 'SELECT * FROM "a""b"');
  assert.equal(defaultQuery({tables:[{name:'inventory',columns:[]}]},'postgres').sql,'SELECT * FROM "inventory"');
  const prompt = buildPrompt('generate', {tables:[{name:'inventory',columns:[]}]}, '', 'read', 'Loopback', 'postgres', 'opengauss');
  assert.match(prompt, /"engine":"postgres","dialect":"opengauss"/);
  assert.match(prompt, /Never execute anything/);
});
