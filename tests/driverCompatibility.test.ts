import assert from 'node:assert/strict';
import test from 'node:test';
import { KafkaDriver } from '../src/drivers/kafkaDriver';
import { KvHttpDriver } from '../src/drivers/kvHttpDriver';
import { MqHttpDriver } from '../src/drivers/mqHttpDriver';
import { MysqlDriver } from '../src/drivers/mysqlDriver';
import { PostgresDriver } from '../src/drivers/postgresDriver';
import { SearchVectorDriver } from '../src/drivers/searchVectorDriver';
import type { ByteStreamTransport, HttpRequestOptions } from '../src/drivers/types';

function captureSql(driver: PostgresDriver | MysqlDriver) {
  const queries: string[] = [];
  Object.assign(driver, {
    async query(sql: string) {
      queries.push(sql);
      return { results: [{ rows: [] }] };
    },
  });
  return queries;
}

for (const [engine, version] of [['opengauss', '9.2.4'], ['kwdb', '9.5.0'], ['postgres', '16.1']] as const) {
  test(engine + ' uses compatible table statistics and auto-increment metadata', async () => {
    const driver = new PostgresDriver(engine);
    Object.defineProperty(driver, 'serverVersion', { value: version });
    const queries = captureSql(driver);
    await driver.listTables('db');
    await driver.getTableStructure('db', 'public', 'items');
    const sql = queries.join('\n');
    assert.equal(sql.includes('pg_stat_get_live_tuples'), engine !== 'kwdb');
    assert.equal(sql.includes('pg_total_relation_size'), engine !== 'kwdb');
    assert.equal(sql.includes('a.attidentity'), engine === 'postgres');
    assert.match(sql, /nextval/);
  });
}

test('StarRocks lists TABLE as well as BASE TABLE without listing views', async () => {
  const driver = new MysqlDriver('starrocks');
  const queries = captureSql(driver);
  await driver.listTables('db');
  assert.match(queries[0], /TABLE_TYPE IN \('BASE TABLE', 'TABLE'\)/);
});

function http(reply: (url: URL, request: HttpRequestOptions) => [number, unknown]): ByteStreamTransport {
  return {
    async connect() { throw new Error('Unexpected socket'); },
    async httpRequest(request) {
      const [status, body] = reply(new URL(request.url), request);
      return { status, headers: {}, body: new TextEncoder().encode(JSON.stringify(body)) };
    },
  };
}

test('ChromaDB updates the existing ID instead of silently keeping the old document', async () => {
  const driver = new SearchVectorDriver('chromadb');
  const documents = new Map<string, string>();
  await driver.connect({ engine: 'chromadb' }, http((url, request) => {
    if (url.pathname.endsWith('/version')) return [200, '0.6.3'];
    if (request.method === 'GET') return [200, { id: 'collection-id' }];
    if (url.pathname.endsWith('/get')) return [200, { ids: [...documents.keys()], documents: [...documents.values()] }];
    const body = JSON.parse(String(request.body));
    const id = body.ids[0];
    if (url.pathname.endsWith('/upsert') || (url.pathname.endsWith('/add') && !documents.has(id))) {
      documents.set(id, body.documents[0]);
    }
    return [200, true];
  }));
  for (const document of ['first', '已修改']) {
    await driver.upsertDocument('items', { document, vector: [0, 1] }, 'same-id');
    const rows = (await driver.search('items', '')).documents;
    assert.deepEqual(rows.map(row => [row.id, row.source.document]), [['same-id', document]]);
  }
  await driver.close();
});

test('Consul retries only unsupported default ns and keeps explicit enterprise namespaces', async () => {
  const driver = new KvHttpDriver('consul');
  const calls: string[] = [];
  const transport = http((url, request) => {
    if (url.pathname === '/v1/agent/self') return [200, {}];
    calls.push(request.method + ' ' + url.pathname + url.search);
    if (url.searchParams.has('ns')) return [400, 'Invalid query parameter: "ns" - Namespaces are a Consul Enterprise feature'];
    if (url.pathname === '/v1/catalog/services') return [200, {}];
    if (request.method === 'GET') return [200, []];
    return [200, true];
  });
  await driver.connect({ engine: 'consul', namespace: 'default' }, transport);
  await driver.listKeys('');
  await driver.putKey('x', 'test');
  await driver.getKey('x');
  await driver.deleteKey('x');
  await driver.listServices();
  await assert.rejects(driver.putKey('x', 'test', { namespace: 'team' }), /Enterprise/);
  assert.deepEqual(calls, [
    'GET /v1/kv/?keys&ns=default', 'GET /v1/kv/?keys', 'PUT /v1/kv/x', 'GET /v1/kv/x',
    'DELETE /v1/kv/x', 'GET /v1/catalog/services', 'PUT /v1/kv/x?ns=team',
  ]);
  await driver.close();
  await driver.connect({ engine: 'consul', namespace: 'team' }, http((url) => {
    if (url.pathname === '/v1/agent/self') return [200, {}];
    assert.equal(url.searchParams.get('ns'), 'default');
    return [400, 'invalid value'];
  }));
  await assert.rejects(driver.putKey('x', 'test', { namespace: 'default' }), /invalid value/);
  await driver.close();
});

for (const engine of ['pulsar', 'mq'] as const) {
  test(engine + ' sends a message batch and checks individual acknowledgments', async () => {
    const driver = new MqHttpDriver(engine);
    let accepted = true;
    await driver.connect({ engine }, http((url, request) => {
      if (request.method === 'GET') return [200, []];
      assert.equal(url.pathname, '/topics/persistent/public/default/items');
      assert.deepEqual(JSON.parse(String(request.body)), { messages: [{ payload: '中文', key: 'k' }] });
      return [200, { messagePublishResults: accepted
        ? [{ messageId: '5:0:-1', errorCode: 0 }]
        : [{ errorCode: 3, errorMsg: 'rejected' }] }];
    }));
    assert.deepEqual(await driver.publishMessage('items', '中文', { routingKey: 'k' }), { routed: true });
    accepted = false;
    await assert.rejects(driver.publishMessage('items', '中文', { routingKey: 'k' }), /rejected/);
    await driver.close();
  });
}

test('Kafka serializes complete frames and releases the queue after a failed request', async () => {
  const driver = new KafkaDriver();
  let response: Buffer | undefined;
  let failNext = false;
  await driver.connect({ engine: 'kafka' }, {
    async connect() {
      return {
        async write(bytes) {
          assert.equal(response, undefined, 'previous response is still pending');
          if (failNext) {
            failNext = false;
            throw new Error('write failed');
          }
          const request = Buffer.from(bytes);
          // Empty Metadata v1 has three int32s. ApiVersions and ListGroups have an error and count.
          response = Buffer.alloc(request.readInt16BE(4) === 3 ? 20 : 14);
          response.writeInt32BE(response.length - 4);
          response.writeInt32BE(request.readInt32BE(8), 4);
        },
        async read() {
          const next = response;
          response = undefined;
          return next ?? null;
        },
        async close() {},
      };
    },
  });
  await Promise.all([driver.getOverview(), driver.listConsumerGroups()]);
  failNext = true;
  await Promise.all([
    assert.rejects(driver.listConsumerGroups(), /write failed/),
    driver.listConsumerGroups(),
  ]);
  const queued = Array.from({ length: 64 }, () => driver.listConsumerGroups());
  await assert.rejects(driver.listConsumerGroups(), /queue full/);
  await Promise.all(queued);
  await driver.listConsumerGroups();
  const stale = driver.listConsumerGroups();
  await driver.close();
  await assert.rejects(stale, /not connected/);
});
