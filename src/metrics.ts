export class Metrics {
  private counters = new Map<string, number>();
  inc(name: string, by = 1) {
    this.counters.set(name, (this.counters.get(name) ?? 0) + by);
  }
  snapshot() {
    return Object.fromEntries([...this.counters.entries()].sort());
  }
}
