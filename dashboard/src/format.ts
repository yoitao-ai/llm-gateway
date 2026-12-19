export const usd = (n: number) => (n >= 1 ? `$${n.toFixed(2)}` : `$${n.toFixed(4)}`);
export const int = (n: number) => n.toLocaleString('en-US');
export const ms = (n: number | null) => (n === null ? '-' : `${Math.round(n)} ms`);
export const pct = (part: number, whole: number) => (whole ? `${((100 * part) / whole).toFixed(1)}%` : '-');
