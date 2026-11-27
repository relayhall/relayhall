/**
 * A suite that needs its own ACTIVE identity provider (at most one provider is active at a time)
 * disables the active one first. This puts the state back: the suite's own providers are disabled
 * and the ones it disabled are active again, so the next suite on the same database starts from
 * what it found.
 */
export interface Queryable {
  query: (text: string, params?: unknown[]) => Promise<{ rows: any[] }>;
}

export function identityProviderSwap(db: Queryable) {
  const disabledByUs: string[] = [];
  const ownProviders: string[] = [];
  return {
    /** Disable whatever provider is active, remembering it. */
    async disableActive(): Promise<void> {
      const rows = (await db.query(
        "UPDATE identity_providers SET status = 'disabled' WHERE status = 'active' RETURNING id")).rows;
      disabledByUs.push(...rows.map((row) => String(row.id)));
    },
    /** Name a provider the suite inserted, so the restore disables it. */
    own(id: string): void {
      ownProviders.push(id);
    },
    async restore(): Promise<void> {
      if (ownProviders.length) {
        await db.query("UPDATE identity_providers SET status = 'disabled' WHERE id = ANY($1::uuid[])", [ownProviders]);
      }
      if (disabledByUs.length) {
        await db.query("UPDATE identity_providers SET status = 'active' WHERE id = ANY($1::uuid[])", [disabledByUs]);
      }
      ownProviders.length = 0;
      disabledByUs.length = 0;
    },
  };
}
