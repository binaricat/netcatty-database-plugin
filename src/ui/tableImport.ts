import type { CellValue, RelationalDriver } from '../drivers/types';
import type { ImportedTableData } from '../sql/exportImport';
import type { ImportWizardTarget } from './types';

export async function executeTableImport(
  driver: RelationalDriver,
  target: ImportWizardTarget,
  parsed: ImportedTableData | null,
  mapping: Record<string, string | null>,
  sqlStatements: readonly string[] | null,
): Promise<void> {
  let statements: readonly string[];
  if (sqlStatements !== null) {
    statements = sqlStatements;
  } else {
    if (!parsed || !target.structure) throw new Error('Table structure is required to import rows. Refresh the table and retry.');
    if (parsed.rows.length === 0) throw new Error('The file contains no rows to import.');
    const columns = new Set(target.structure.columns.map((c) => c.name));
    const mapped = parsed.columns.map((column, index) => ({ column: mapping[column], index }))
      .filter((entry): entry is { column: string; index: number } => Boolean(entry.column));
    if (!mapped.length) throw new Error('Map at least one source column before importing.');
    if (mapped.some((entry) => !columns.has(entry.column))) throw new Error('The column mapping contains an unknown target column.');
    if (new Set(mapped.map((entry) => entry.column)).size !== mapped.length) throw new Error('Map each target column only once.');
    const inserts = parsed.rows.map((row) => {
      const values: Record<string, CellValue> = {};
      for (const entry of mapped) values[entry.column] = row[entry.index] ?? null;
      return { values };
    });
    statements = driver.generateBatchMutations(target.database, target.schema, target.table, target.structure, { inserts }).statements;
  }
  if (!statements.length) throw new Error('The file contains no executable statements.');
  await driver.applyBatchMutations(statements);
}
