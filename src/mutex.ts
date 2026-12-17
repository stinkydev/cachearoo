// Promise-based locks. acquire() resolves with a release function; callers
// must call it exactly once (use try/finally).

export type Release = () => void;

export class Mutex {
  private tail: Promise<void> = Promise.resolve();

  public acquire(): Promise<Release> {
    let release: Release;
    const next = new Promise<void>(resolve => { release = resolve; });
    const ready = this.tail.then(() => release);
    this.tail = this.tail.then(() => next);
    return ready;
  }
}

// One lock per key, so work on different keys never waits on each other.
// A key's entry is dropped once nobody holds or waits for it.
export class KeyedMutex {
  private locks = new Map<string, { mutex: Mutex; users: number }>();

  public async acquire(key: string): Promise<Release> {
    let entry = this.locks.get(key);
    if (!entry) {
      entry = { mutex: new Mutex(), users: 0 };
      this.locks.set(key, entry);
    }
    entry.users += 1;
    const release = await entry.mutex.acquire();
    let released = false;
    return () => {
      if (released) return;
      released = true;
      release();
      entry.users -= 1;
      if (entry.users === 0) this.locks.delete(key);
    };
  }

  // number of keys currently locked or waited for (for tests)
  public get size() {
    return this.locks.size;
  }
}
