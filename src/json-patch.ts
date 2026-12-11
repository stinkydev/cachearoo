// JSON Patch (RFC 6902), ported from json-patch 0.7.0 (MIT, Copyright (c)
// Thomas Parslow / dharmafly), which Cachearoo used before. The port keeps
// that package's behaviour on purpose, quirks included, so PATCH requests
// give the same results and errors as before:
// - apply() changes the document in place and returns it (or the new root);
// - a single operation object is accepted as well as an array;
// - error names and messages are the same.

export class JSONPatchError extends Error {
  constructor(message = 'JSON patch error') {
    super(message);
    this.name = 'JSONPatchError';
  }
}

export class InvalidPointerError extends Error {
  constructor(message = 'Invalid pointer') {
    super(message);
    this.name = 'InvalidPointer';
  }
}

export class InvalidPatchError extends JSONPatchError {
  constructor(message = 'Invalid patch') {
    super(message);
    this.name = 'InvalidPatch';
  }
}

export class PatchConflictError extends JSONPatchError {
  constructor(message = 'Patch conflict') {
    super(message);
    this.name = 'PatchConflictError';
  }
}

export class PatchTestFailed extends Error {
  constructor(message = 'Patch test failed') {
    super(message);
    this.name = 'PatchTestFailed';
  }
}

const toStr = Object.prototype.toString;
const hasOwn = Object.prototype.hasOwnProperty;
const isArray = (o: any) => toStr.call(o) === '[object Array]';
const isObject = (o: any) => toStr.call(o) === '[object Object]';
const isString = (o: any) => toStr.call(o) === '[object String]';

function isEqualInner(a: any, b: any, stack: any[]): boolean {
  if (a === b) return a !== 0 || 1 / a === 1 / b;
  if (a === null || b === null) return a === b;
  const className = toStr.call(a);
  if (className !== toStr.call(b)) return false;
  if (typeof a !== 'object' || typeof b !== 'object') return false;
  for (let i = stack.length - 1; i >= 0; i -= 1) {
    if (stack[i] === a) return true;
  }
  stack.push(a);
  let size = 0;
  let result = true;
  if (className === '[object Array]') {
    size = a.length;
    result = size === b.length;
    if (result) {
      while (size--) {
        if (!(result = (size in a) === (size in b) && isEqualInner(a[size], b[size], stack))) break;
      }
    }
  } else {
    if (a.constructor !== b.constructor) return false;
    for (const key in a) {
      if (hasOwn.call(a, key)) {
        size++;
        if (!(result = hasOwn.call(b, key) && isEqualInner(a[key], b[key], stack))) break;
      }
    }
    if (result) {
      for (const key in b) {
        if (hasOwn.call(b, key) && !size--) break;
      }
      result = !size;
    }
  }
  stack.pop();
  return result;
}

// json-patch 0.7.0 ran in sloppy mode, where setting or deleting a property of
// a primitive (or a read-only property) is silently ignored. This module is
// strict mode, where those throw, so property writes go through these.
// null and undefined still throw a TypeError, as they did.
function setProperty(target: any, key: any, value: any) {
  if (target === null || target === undefined) {
    target[key] = value;
  } else if (Object(target) === target) {
    Reflect.set(target, key, value);
  }
}

function deleteProperty(target: any, key: any) {
  if (target === null || target === undefined) {
    delete target[key];
  } else if (Object(target) === target) {
    Reflect.deleteProperty(target, key);
  }
}

const escapedSlash = /~1/g;
const escapedTilde = /~0/g;
const accessorMatch = /^[-+]?\d+$/;

class JSONPointer {
  public accessor: any;
  public steps: string[];

  constructor(public path: string) {
    let steps: string[] = [];
    if (path && (steps = path.split('/')).shift() !== '') {
      throw new InvalidPointerError();
    }
    steps = steps.map(step => step.replace(escapedSlash, '/').replace(escapedTilde, '~'));
    this.accessor = steps.pop();
    this.steps = steps;
  }

  public getReference(parent: any) {
    for (const s of this.steps) {
      const step: any = isArray(parent) ? parseInt(s, 10) : s;
      if (!(step in parent)) {
        throw new PatchConflictError('Array location out of bounds or not an instance property');
      }
      parent = parent[step];
    }
    return parent;
  }

  public coerce(reference: any, accessor: any) {
    if (isArray(reference) && isString(accessor)) {
      if (accessor === '-') return reference.length;
      if (accessorMatch.test(accessor)) return parseInt(accessor, 10);
      throw new InvalidPointerError('Invalid array index number');
    }
    return accessor;
  }
}

abstract class Operation {
  public path: JSONPointer;

  constructor(public patch: any) {
    if (!('path' in patch)) throw new InvalidPatchError();
    this.validate(patch);
    this.path = new JSONPointer(patch.path);
    this.initialize(patch);
  }

  protected initialize(patch: any) { /* optional */ }
  protected validate(patch: any) { /* optional */ }
  public abstract apply(document: any): any;
}

class AddOperation extends Operation {
  protected validate(patch: any) {
    if (!('value' in patch)) throw new InvalidPatchError();
  }

  public apply(document: any) {
    const reference = this.path.getReference(document);
    let accessor = this.path.accessor;
    const value = this.patch.value;
    if (isArray(reference)) {
      accessor = this.path.coerce(reference, accessor);
      if (accessor < 0 || accessor > reference.length) {
        throw new PatchConflictError(`Index ${accessor} out of bounds`);
      }
      reference.splice(accessor, 0, value);
    } else if (accessor == null) {
      document = value;
    } else {
      setProperty(reference, accessor, value);
    }
    return document;
  }
}

class RemoveOperation extends Operation {
  public apply(document: any) {
    const reference = this.path.getReference(document);
    let accessor = this.path.accessor;
    if (isArray(reference)) {
      accessor = this.path.coerce(reference, accessor);
      if (accessor >= reference.length) throw new PatchConflictError(`Value at ${accessor} does not exist`);
      reference.splice(accessor, 1);
    } else {
      if (!(accessor in reference)) throw new PatchConflictError(`Value at ${accessor} does not exist`);
      deleteProperty(reference, accessor);
    }
    return document;
  }
}

class ReplaceOperation extends Operation {
  protected validate(patch: any) {
    if (!('value' in patch)) throw new InvalidPatchError();
  }

  public apply(document: any) {
    const reference = this.path.getReference(document);
    let accessor = this.path.accessor;
    const value = this.patch.value;
    if (accessor == null) return value;
    if (isArray(reference)) {
      accessor = this.path.coerce(reference, accessor);
      if (accessor >= reference.length) throw new PatchConflictError(`Value at ${accessor} does not exist`);
      reference.splice(accessor, 1, value);
    } else {
      if (!(accessor in reference)) throw new PatchConflictError(`Value at ${accessor} does not exist`);
      setProperty(reference, accessor, value);
    }
    return document;
  }
}

class TestOperation extends Operation {
  protected validate(patch: any) {
    if (!('value' in patch)) throw new InvalidPatchError("'value' member is required");
  }

  public apply(document: any) {
    const reference = this.path.getReference(document);
    let accessor = this.path.accessor;
    if (isArray(reference)) accessor = this.path.coerce(reference, accessor);
    if (!isEqualInner(reference[accessor], this.patch.value, [])) throw new PatchTestFailed();
    return document;
  }
}

class MoveOperation extends Operation {
  public from: JSONPointer;
  private noop = false;

  protected validate(patch: any) {
    if (!('from' in patch)) throw new InvalidPatchError("'from' member is required");
  }

  protected initialize(patch: any) {
    this.from = new JSONPointer(patch.from);
    const len = this.from.steps.length;
    let within = true;
    // 0.7.0 compares one step past the end (i <= len); kept as it was.
    for (let i = 0; i <= len; i += 1) {
      if (this.from.steps[i] !== this.path.steps[i]) {
        within = false;
        break;
      }
    }
    if (within) {
      if (this.path.steps.length !== len) {
        throw new InvalidPatchError("'to' member cannot be a descendent of 'path'");
      }
      if (this.from.accessor === this.path.accessor) this.noop = true;
    }
  }

  protected take(document: any) {
    const reference = this.from.getReference(document);
    let accessor = this.from.accessor;
    if (isArray(reference)) {
      accessor = this.from.coerce(reference, accessor);
      if (accessor >= reference.length) throw new PatchConflictError(`Value at ${accessor} does not exist`);
      return reference.splice(accessor, 1)[0];
    }
    if (!(accessor in reference)) throw new PatchConflictError(`Value at ${accessor} does not exist`);
    const value = reference[accessor];
    deleteProperty(reference, accessor);
    return value;
  }

  public apply(document: any) {
    if (this.noop) return document;
    const value = this.take(document);
    const reference = this.path.getReference(document);
    let accessor = this.path.accessor;
    if (isArray(reference)) {
      accessor = this.path.coerce(reference, accessor);
      if (accessor < 0 || accessor > reference.length) {
        throw new PatchConflictError(`Index ${accessor} out of bounds`);
      }
      reference.splice(accessor, 0, value);
    } else {
      if (accessor in reference) throw new PatchConflictError(`Value at ${accessor} exists`);
      setProperty(reference, accessor, value);
    }
    return document;
  }
}

class CopyOperation extends MoveOperation {
  protected take(document: any) {
    const reference = this.from.getReference(document);
    let accessor = this.from.accessor;
    if (isArray(reference)) {
      accessor = this.from.coerce(reference, accessor);
      if (accessor >= reference.length) throw new PatchConflictError(`Value at ${accessor} does not exist`);
      return reference.slice(accessor, accessor + 1)[0];
    }
    if (!(accessor in reference)) throw new PatchConflictError(`Value at ${accessor} does not exist`);
    return reference[accessor];
  }
}

const operations: Record<string, new (patch: any) => Operation> = {
  add: AddOperation,
  remove: RemoveOperation,
  replace: ReplaceOperation,
  move: MoveOperation,
  copy: CopyOperation,
  test: TestOperation,
};

export function compile(patch: any): (document: any) => any {
  if (!isArray(patch)) {
    if (isObject(patch)) {
      patch = [patch];
    } else {
      throw new InvalidPatchError('patch must be an object or array');
    }
  }
  const ops: Operation[] = patch.map((p: any) => {
    const Op = hasOwn.call(operations, p.op) ? operations[p.op] : undefined;
    if (!Op) throw new InvalidPatchError(`invalid operation: ${p.op}`);
    return new Op(p);
  });
  return (document: any) => ops.reduce((doc, op) => op.apply(doc), document);
}

export function apply(document: any, patch: any): any {
  return compile(patch)(document);
}
