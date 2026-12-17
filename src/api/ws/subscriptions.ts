// Which clients subscribe to which (bucket, key) pairs, indexed so that a
// change finds its subscribers without scanning every client.
//
// A registration { bucket, key } matches a change when each of its fields is
// either equal to the change's (===, as before) or '*'.

export interface IEventRegistration {
  bucket: any;
  key: any;
}

const ANY = '*';

interface IEntry<T> {
  client: T;
  registrations: IEventRegistration[];
  // the last broadcast that visited this client; how a client registered
  // several ways is called once per change, without a Set per change
  stamp: number;
}

export class SubscriptionIndex<T> {
  // bucket -> key -> entries
  private index = new Map<any, Map<any, Set<IEntry<T>>>>();
  private entries = new Map<T, IEntry<T>>();
  private stamp = 0;

  // Replace a client's registrations. Anything that is not an array
  // registers nothing, and neither do entries that are not objects.
  public set(client: T, registrations: unknown) {
    this.remove(client);
    const list = Array.isArray(registrations)
      ? registrations.filter(r => r !== null && typeof r === 'object') as IEventRegistration[]
      : [];
    if (list.length === 0) return;
    const entry: IEntry<T> = { client, registrations: list, stamp: 0 };
    this.entries.set(client, entry);
    for (const r of list) {
      let keys = this.index.get(r.bucket);
      if (!keys) {
        keys = new Map();
        this.index.set(r.bucket, keys);
      }
      let set = keys.get(r.key);
      if (!set) {
        set = new Set();
        keys.set(r.key, set);
      }
      set.add(entry);
    }
  }

  public remove(client: T) {
    const entry = this.entries.get(client);
    if (!entry) return;
    this.entries.delete(client);
    for (const r of entry.registrations) {
      const keys = this.index.get(r.bucket);
      const set = keys && keys.get(r.key);
      if (!set) continue;
      set.delete(entry);
      if (set.size === 0) {
        keys.delete(r.key);
        if (keys.size === 0) this.index.delete(r.bucket);
      }
    }
  }

  // Calls fn once for every client subscribed to (bucket, key). fn must not
  // start another forEachSubscriber (broadcasts only send, so they do not).
  public forEachSubscriber(bucket: any, key: any, fn: (client: T) => void) {
    const stamp = ++this.stamp;
    const visit = (set: Set<IEntry<T>> | undefined) => {
      if (!set) return;
      for (const entry of set) {
        if (entry.stamp === stamp) continue;
        entry.stamp = stamp;
        fn(entry.client);
      }
    };
    const fromBucket = (b: any) => {
      const keys = this.index.get(b);
      if (!keys) return;
      visit(keys.get(key));
      if (key !== ANY) visit(keys.get(ANY));
    };
    fromBucket(bucket);
    if (bucket !== ANY) fromBucket(ANY);
  }
}
