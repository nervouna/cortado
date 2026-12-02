import { DurableObject } from "cloudflare:workers";

export class PaidBudget extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.storage.sql.exec(
      "CREATE TABLE IF NOT EXISTS reservations (id TEXT PRIMARY KEY, day TEXT NOT NULL, micros INTEGER NOT NULL, reserved INTEGER NOT NULL)",
    );
  }

  reserve(micros: number): string | null {
    const cents = Number(this.env.DAILY_BUDGET_CENTS);
    const limit = cents * 10_000;
    if (
      !Number.isSafeInteger(cents) ||
      !Number.isSafeInteger(limit) ||
      cents < 0 ||
      !Number.isSafeInteger(micros) ||
      micros <= 0
    )
      return null;
    const day = new Date().toISOString().slice(0, 10);
    const sql = this.ctx.storage.sql;
    return this.ctx.storage.transactionSync(() => {
      sql.exec("DELETE FROM reservations WHERE day < ?", day);
      const { used, exceeded } = sql
        .exec<{ used: number; exceeded: number }>(
          "SELECT COALESCE(SUM(micros), 0) AS used, COALESCE(MAX(micros > reserved), 0) AS exceeded FROM reservations WHERE day = ?",
          day,
        )
        .one();
      if (exceeded || micros > limit - used) return null;
      const id = crypto.randomUUID();
      sql.exec("INSERT INTO reservations VALUES (?, ?, ?, ?)", id, day, micros, micros);
      return id;
    });
  }

  settle(id: string, micros: number): void {
    if (!Number.isSafeInteger(micros) || micros < 0) throw new Error("Invalid settlement.");
    this.ctx.storage.sql.exec("UPDATE reservations SET micros = ? WHERE id = ?", micros, id);
  }
}
