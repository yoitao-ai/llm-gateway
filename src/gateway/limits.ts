// Per-key request rate (token bucket) and monthly budget (reserve then settle).

export class RateLimiter {
  private readonly buckets = new Map<string, { tokens: number; at: number }>();

  /** Returns 0 when allowed, otherwise seconds until a request would be allowed. */
  take(keyId: string, perMinute: number, now = Date.now()): number {
    const b = this.buckets.get(keyId) ?? { tokens: perMinute, at: now };
    b.tokens = Math.min(perMinute, b.tokens + ((now - b.at) / 60_000) * perMinute);
    b.at = now;
    this.buckets.set(keyId, b);
    if (b.tokens >= 1) {
      b.tokens -= 1;
      return 0;
    }
    return Math.ceil(((1 - b.tokens) * 60) / perMinute);
  }
}

export function monthOf(ms: number): string {
  return new Date(ms).toISOString().slice(0, 7);
}

export interface Reservation {
  keyId: string;
  month: string;
  amount: number;
}

/**
 * Admission control for monthly spend. A request reserves a conservative upper
 * bound of its cost before it starts; when it ends, the reservation is released
 * and the measured cost is added to the month's spend.
 */
export class Budget {
  private readonly spent = new Map<string, number>(); // `${month}|${key}`
  private readonly reserved = new Map<string, number>();

  constructor(initialSpend: Map<string, number> = new Map(), month = monthOf(Date.now())) {
    for (const [key, usd] of initialSpend) this.spent.set(`${month}|${key}`, usd);
  }

  /** Returns undefined when the reservation would push the key over its limit. */
  reserve(keyId: string, limitUsd: number, amount: number, now = Date.now()): Reservation | undefined {
    const id = `${monthOf(now)}|${keyId}`;
    const committed = (this.spent.get(id) ?? 0) + (this.reserved.get(id) ?? 0);
    if (committed + amount > limitUsd) return undefined;
    this.reserved.set(id, (this.reserved.get(id) ?? 0) + amount);
    return { keyId, month: monthOf(now), amount };
  }

  settle(r: Reservation, actualUsd: number): void {
    const id = `${r.month}|${r.keyId}`;
    this.reserved.set(id, (this.reserved.get(id) ?? 0) - r.amount);
    this.spent.set(id, (this.spent.get(id) ?? 0) + actualUsd);
  }

  spentUsd(keyId: string, now = Date.now()): number {
    return this.spent.get(`${monthOf(now)}|${keyId}`) ?? 0;
  }
}
