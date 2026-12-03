import { getSchemaVersion, listAppliedMigrations } from "./migrator";
import { migrate } from "./repository";

migrate();
// Evidence for the deploy log: which schema version this database is at and what the ledger holds.
const applied = listAppliedMigrations().map((row) => `${row.name}@${row.appliedAt}`);
console.log(`BudgetSpin database migrated and seeded. Schema version ${getSchemaVersion()}; ledger: ${applied.join(", ")}`);
