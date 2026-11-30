/**
 * 76-Engine Live Catalog Supplement (`#250` Categories 3a + 3b).
 *
 * Ensures `netcatty-database-plugin` covers all 76 live supported engine profiles
 * while strictly reusing icon IDs bundled in `assets/icons/*-{light,dark}.{png,svg}`
 * so `check-assets.mjs` and the 256 host resource path cap are never violated.
 */

import type { DatabaseDriverProfile, DatabaseDriverVariant } from './databaseTypes';

/**
 * Valid icon IDs currently bundled in `assets/icons/` (32 icons = 128 files total).
 */
export const VALID_ASSET_ICON_IDS = [
  'access',
  'argo',
  'bigquery',
  'cache',
  'cassandra',
  'chromadb',
  'clickhouse',
  'cloudberry',
  'cloudflare-d1',
  'cockroachdb',
  'consul',
  'couchdb',
  'dameng',
  'databend',
  'databricks',
  'db2',
  'dolt',
  'doris',
  'dremio',
  'duckdb',
  'dynamodb',
  'easysearch',
  'elasticsearch',
  'etcd',
  'exasol',
  'firebird',
  'gaussdb',
  'gbase8c',
  'gbase8s',
  'goldendb',
  'greatsql',
  'h2',
  'hbase',
  'highgo',
  'hive',
  'ignite',
  'impala',
  'influxdb',
  'informix',
  'iotdb',
  'iris',
  'jdbc',
  'jdbcx',
  'kafka',
  'kingbase',
  'kwdb',
  'kylin',
  'kyuubi',
  'manticoresearch',
  'mariadb',
  'meilisearch',
  'milvus',
  'mongodb',
  'mq',
  'mqtt',
  'mysql',
  'nacos',
  'nebula',
  'neo4j',
  'oceanbase',
  'opengauss',
  'opentenbase',
  'oracle',
  'oscar',
  'polardb',
  'postgresql',
  'prestosql',
  'pulsar',
  'qdrant',
  'questdb',
  'rabbitmq',
  'redis',
  'redshift',
  'rocketmq',
  'rqlite',
  'salesforce',
  'saphana',
  'scylladb',
  'selectdb',
  'snowflake',
  'solr',
  'spanner',
  'spark',
  'sqlite',
  'sqlserver',
  'starrocks',
  'sundb',
  'tdengine',
  'tdsql',
  'teradata',
  'tidb',
  'transwarp-inceptor',
  'trino',
  'turso',
  'uxdb',
  'vastbase',
  'vertica',
  'victoriametrics',
  'weaviate',
  'xugu',
  'yashandb',
  'zookeeper',
] as const;

export type ValidAssetIconId = (typeof VALID_ASSET_ICON_IDS)[number];

export interface EngineCatalogProfile extends Omit<DatabaseDriverProfile, 'id' | 'icon'> {
  id: string;
  icon: ValidAssetIconId;
}

/**
 * Category 3a supplement: PG-compatible endpoint variant for `gbase8c`.
 */
export const GBASE8C_PG_COMPAT_VARIANT: Omit<DatabaseDriverVariant, 'id'> & { id: string } = {
  id: 'gbase-8c-pg',
  label: 'GBase 8c / PG-compatible mode',
  defaultPort: 5432,
  wireFamily: 'postgres',
  authPolicy: 'gauss-legacy',
  metadata: 'pg',
  modeCheck: 'pg-compatibility',
};

/**
 * Category 3a: Wire-compatible live aliases missing from the base 57-driver registry.
 */
export const ENGINE_LIVE_ALIAS_ADDITIONS: readonly EngineCatalogProfile[] = [
  {
    id: 'oceanbase-oracle',
    label: 'OceanBase Oracle Mode',
    category: 'domestic',
    wireFamily: 'mysql',
    defaultPort: 2883,
    fields: ['hostname', 'port', 'database', 'username', 'password', 'tls'],
    icon: 'oceanbase',
    source: 'plugins/connection-types/profiles/catalog.yaml; plugins/connection-types/oceanbase-oracle.yaml',
    qualification: 'alias',
  },
  {
    id: 'custom_postgres',
    label: 'Custom (PostgreSQL)',
    category: 'relational',
    wireFamily: 'postgres',
    defaultPort: 5432,
    fields: ['hostname', 'port', 'database', 'username', 'password', 'tls'],
    icon: 'postgresql',
    source: 'plugins/connection-types/profiles/catalog.yaml',
    qualification: 'alias',
  },
  {
    id: 'custom_mysql',
    label: 'Custom (MySQL)',
    category: 'relational',
    wireFamily: 'mysql',
    defaultPort: 3306,
    fields: ['hostname', 'port', 'database', 'username', 'password', 'tls'],
    icon: 'mysql',
    source: 'plugins/connection-types/profiles/catalog.yaml',
    qualification: 'alias',
  },
  {
    id: 'mongodb-legacy',
    label: 'MongoDB (Legacy)',
    category: 'document',
    wireFamily: 'mongodb',
    defaultPort: 27017,
    fields: ['hostname', 'port', 'database', 'username', 'password', 'tls'],
    icon: 'mongodb',
    source: 'plugins/connection-types/profiles/catalog.yaml',
    qualification: 'alias',
  },
  {
    id: 'etcd-v2',
    label: 'etcd 2.x (v2 API)',
    category: 'registry',
    wireFamily: 'kv',
    defaultPort: 2379,
    fields: ['hostname', 'port', 'username', 'password', 'tls'],
    icon: 'etcd',
    source: 'plugins/connection-types/profiles/catalog.yaml',
    qualification: 'alias',
  },
];

/**
 * Category 3b: All 17 new live pure-TS engines (plus `scylladb` CQL alias and `mq` Pulsar catalog alias).
 */
export const ENGINE_NEW_LIVE_ADDITIONS: readonly EngineCatalogProfile[] = [
  {
    id: 'cloudflare-d1',
    label: 'Cloudflare D1',
    category: 'lightweight',
    wireFamily: 'http_sql',
    defaultPort: 443,
    fields: ['accountId', 'database', 'apiKey', 'tls'],
    icon: 'cloudflare-d1',
    source: 'plugins/connection-types/profiles/catalog.yaml; plugins/connection-types/cloudflare-d1.yaml',
    qualification: 'wire',
  },
  {
    id: 'solr',
    label: 'Apache Solr',
    category: 'document',
    wireFamily: 'search',
    defaultPort: 8983,
    fields: ['hostname', 'port', 'username', 'password', 'tls'],
    icon: 'solr',
    source: 'plugins/connection-types/profiles/catalog.yaml; plugins/connection-types/solr.yaml',
    qualification: 'wire',
  },
  {
    id: 'milvus',
    label: 'Milvus',
    category: 'graph',
    wireFamily: 'search',
    defaultPort: 19530,
    fields: ['hostname', 'port', 'database', 'username', 'password', 'apiKey', 'tls'],
    icon: 'milvus',
    source: 'plugins/connection-types/profiles/catalog.yaml; plugins/connection-types/milvus.yaml',
    qualification: 'wire',
  },
  {
    id: 'dynamodb',
    label: 'Amazon DynamoDB',
    category: 'document',
    wireFamily: 'search',
    defaultPort: 443,
    fields: ['hostname', 'port', 'region', 'username', 'password', 'tls'],
    icon: 'dynamodb',
    source: 'plugins/connection-types/profiles/catalog.yaml; plugins/connection-types/dynamodb.yaml',
    qualification: 'wire',
  },
  {
    id: 'hbase',
    label: 'Apache HBase',
    category: 'document',
    wireFamily: 'search',
    defaultPort: 8080,
    fields: ['hostname', 'port', 'username', 'password', 'tls'],
    icon: 'hbase',
    source: 'plugins/connection-types/profiles/catalog.yaml; plugins/connection-types/hbase.yaml',
    qualification: 'wire',
  },
  {
    id: 'rabbitmq',
    label: 'RabbitMQ',
    category: 'messaging',
    wireFamily: 'mq',
    defaultPort: 15672,
    fields: ['hostname', 'port', 'vhost', 'username', 'password', 'tls'],
    icon: 'rabbitmq',
    source: 'plugins/connection-types/profiles/catalog.yaml; plugins/connection-types/mq.yaml',
    qualification: 'wire',
  },
  {
    id: 'pulsar',
    label: 'Apache Pulsar',
    category: 'messaging',
    wireFamily: 'mq',
    defaultPort: 8080,
    fields: ['hostname', 'port', 'namespace', 'apiKey', 'tls'],
    icon: 'pulsar',
    source: 'plugins/connection-types/profiles/catalog.yaml; plugins/connection-types/mq.yaml',
    qualification: 'wire',
  },
  {
    id: 'mq',
    label: 'Apache Pulsar (MQ)',
    category: 'messaging',
    wireFamily: 'mq',
    defaultPort: 8080,
    fields: ['hostname', 'port', 'namespace', 'apiKey', 'tls'],
    icon: 'mq',
    source: 'plugins/connection-types/profiles/catalog.yaml',
    qualification: 'alias',
  },
  {
    id: 'iotdb',
    label: 'Apache IoTDB',
    category: 'timeseries',
    wireFamily: 'http_sql',
    defaultPort: 18080,
    fields: ['hostname', 'port', 'username', 'password', 'tls'],
    icon: 'iotdb',
    source: 'plugins/connection-types/profiles/catalog.yaml; plugins/connection-types/iotdb.yaml',
    qualification: 'wire',
  },
  {
    id: 'kylin',
    label: 'Apache Kylin',
    category: 'analytics',
    wireFamily: 'http_sql',
    defaultPort: 7070,
    fields: ['hostname', 'port', 'database', 'username', 'password', 'tls'],
    icon: 'kylin',
    source: 'plugins/connection-types/profiles/catalog.yaml; plugins/connection-types/kylin.yaml',
    qualification: 'wire',
  },
  {
    id: 'databricks',
    label: 'Databricks SQL',
    category: 'analytics',
    wireFamily: 'http_sql',
    defaultPort: 443,
    fields: ['hostname', 'port', 'warehouseId', 'database', 'apiKey', 'tls'],
    icon: 'databricks',
    source: 'plugins/connection-types/profiles/catalog.yaml; plugins/connection-types/databricks.yaml',
    qualification: 'wire',
  },
  {
    id: 'snowflake',
    label: 'Snowflake',
    category: 'analytics',
    wireFamily: 'http_sql',
    defaultPort: 443,
    fields: ['hostname', 'port', 'accountId', 'warehouseId', 'database', 'schema', 'apiKey', 'tls'],
    icon: 'snowflake',
    source: 'plugins/connection-types/profiles/catalog.yaml; plugins/connection-types/snowflake.yaml',
    qualification: 'wire',
  },
  {
    id: 'bigquery',
    label: 'BigQuery',
    category: 'analytics',
    wireFamily: 'http_sql',
    defaultPort: 443,
    fields: ['accountId', 'schema', 'region', 'apiKey', 'tls'],
    icon: 'bigquery',
    source: 'plugins/connection-types/profiles/catalog.yaml; plugins/connection-types/bigquery.yaml',
    qualification: 'wire',
  },
  {
    id: 'salesforce',
    label: 'Salesforce',
    category: 'analytics',
    wireFamily: 'http_sql',
    defaultPort: 443,
    fields: ['hostname', 'port', 'apiKey', 'tls'],
    icon: 'salesforce',
    source: 'plugins/connection-types/profiles/catalog.yaml; plugins/connection-types/salesforce.yaml',
    qualification: 'wire',
  },
  {
    id: 'cassandra',
    label: 'Apache Cassandra',
    category: 'document',
    wireFamily: 'cql',
    defaultPort: 9042,
    fields: ['hostname', 'port', 'database', 'username', 'password', 'tls'],
    icon: 'cassandra',
    source: 'plugins/connection-types/profiles/catalog.yaml; plugins/connection-types/cassandra.yaml',
    qualification: 'wire',
  },
  {
    id: 'scylladb',
    label: 'ScyllaDB',
    category: 'document',
    wireFamily: 'cql',
    defaultPort: 9042,
    fields: ['hostname', 'port', 'database', 'username', 'password', 'tls'],
    icon: 'scylladb',
    source: 'CQL Native Protocol v4 wire-compatible alias to cassandra',
    qualification: 'alias',
  },
  {
    id: 'mqtt',
    label: 'MQTT',
    category: 'messaging',
    wireFamily: 'mq',
    defaultPort: 1883,
    fields: ['hostname', 'port', 'username', 'password', 'tls'],
    icon: 'mqtt',
    source: 'plugins/connection-types/profiles/catalog.yaml; plugins/connection-types/mqtt.yaml',
    qualification: 'wire',
  },
  {
    id: 'zookeeper',
    label: 'Apache ZooKeeper',
    category: 'registry',
    wireFamily: 'kv',
    defaultPort: 2181,
    fields: ['hostname', 'port', 'namespace', 'tls'],
    icon: 'zookeeper',
    source: 'plugins/connection-types/profiles/catalog.yaml; plugins/connection-types/zookeeper.yaml',
    qualification: 'wire',
  },
  {
    id: 'kafka',
    label: 'Apache Kafka',
    category: 'messaging',
    wireFamily: 'mq',
    defaultPort: 9092,
    fields: ['hostname', 'port', 'username', 'password', 'tls'],
    icon: 'kafka',
    source: 'plugins/connection-types/profiles/catalog.yaml; plugins/connection-types/mq.yaml',
    qualification: 'wire',
  },
];

/**
 * Unpackaged/catalog-only engines are intentionally removed so only live drivers are exposed.
 */
export const ENGINE_CATALOG_ONLY_ADDITIONS: readonly EngineCatalogProfile[] = [];

/**
 * Combined deduplicated list of all live engine catalog additions (Categories 3a + 3b).
 */
export const ENGINE_CATALOG_ADDITIONS: readonly EngineCatalogProfile[] = [
  ...ENGINE_LIVE_ALIAS_ADDITIONS,
  ...ENGINE_NEW_LIVE_ADDITIONS,
];

/**
 * Merge `ENGINE_CATALOG_ADDITIONS` into an existing `drivers` array without duplicate IDs.
 */
export function mergeEngineCatalogProfiles<T extends { id: string }>(
  baseProfiles: readonly T[],
): Array<T | EngineCatalogProfile> {
  const seen = new Set(baseProfiles.map((p) => p.id));
  const merged: Array<T | EngineCatalogProfile> = [...baseProfiles];
  for (const extra of ENGINE_CATALOG_ADDITIONS) {
    if (!seen.has(extra.id)) {
      seen.add(extra.id);
      merged.push(extra);
    }
  }
  return merged;
}
