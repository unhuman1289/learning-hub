import type { EvidenceDb } from './submit.ts';

/** Reserve the POST's remaining D1 statements for best-effort work after confirming the save. */
export function postCommitBudget(db: EvidenceDb, limit: number, routeRemaining: () => number): EvidenceDb {
  let remaining = limit;
  const raw = new WeakMap<object, ReturnType<EvidenceDb['prepare']>>();
  const spend = (count: number) => {
    if (count > Math.min(remaining, routeRemaining())) throw new Error('Submission post-commit statement budget exhausted.');
    remaining -= count;
  };
  function wrap(statement: ReturnType<EvidenceDb['prepare']>) {
    const wrapped: ReturnType<EvidenceDb['prepare']> = {
      bind: (...args) => wrap(statement.bind(...args)),
      first: () => { spend(1); return statement.first(); },
      all: () => { spend(1); return statement.all(); },
      run: () => { spend(1); return statement.run(); },
    };
    raw.set(wrapped, statement);
    return wrapped;
  }
  return {
    prepare: sql => wrap(db.prepare(sql)),
    async batch(statements) {
      spend(statements.length);
      return db.batch(statements.map(statement => raw.get(statement as object) ?? statement));
    },
  };
}
