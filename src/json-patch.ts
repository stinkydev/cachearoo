// JSON Patch (RFC 6902), ported to TypeScript from json-patch 0.7.0
// (https://github.com/bruth/jsonpatch-js), which Cachearoo used before. The
// port keeps that package's behaviour on purpose, quirks included, so PATCH
// requests give the same results and errors as before:
// - apply() changes the document in place and returns it (or the new root);
// - a single operation object is accepted as well as an array;
// - error names and messages are the same.
//
// json-patch is distributed under this license, which applies to this port:
//
// Copyright (c) 2011-2014 Byron Ruth
// All rights reserved.
//
// Redistribution and use in source and binary forms, with or without modification,
// are permitted provided that the following conditions are met:
//
//     1. Redistributions of source code must retain the above copyright notice,
//        this list of conditions and the following disclaimer.
//
//     2. Redistributions in binary form must reproduce the above copyright
//        notice, this list of conditions and the following disclaimer in the
//        documentation and/or other materials provided with the distribution.
//
// THIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDERS AND CONTRIBUTORS "AS IS" AND
// ANY EXPRESS OR IMPLIED WARRANTIES, INCLUDING, BUT NOT LIMITED TO, THE IMPLIED
// WARRANTIES OF MERCHANTABILITY AND FITNESS FOR A PARTICULAR PURPOSE ARE
// DISCLAIMED. IN NO EVENT SHALL THE COPYRIGHT OWNER OR CONTRIBUTORS BE LIABLE FOR
// ANY DIRECT, INDIRECT, INCIDENTAL, SPECIAL, EXEMPLARY, OR CONSEQUENTIAL DAMAGES
// (INCLUDING, BUT NOT LIMITED TO, PROCUREMENT OF SUBSTITUTE GOODS OR SERVICES;
// LOSS OF USE, DATA, OR PROFITS; OR BUSINESS INTERRUPTION) HOWEVER CAUSED AND ON
// ANY THEORY OF LIABILITY, WHETHER IN CONTRACT, STRICT LIABILITY, OR TORT
// (INCLUDING NEGLIGENCE OR OTHERWISE) ARISING IN ANY WAY OUT OF THE USE OF THIS
// SOFTWARE, EVEN IF ADVISED OF THE POSSIBILITY OF SUCH DAMAGE.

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
  // Both are set by initialize(), which the base constructor calls. They are
  // declared only: a field initializer here would run after super() returns
  // and undo what initialize() set.
  declare public from: JSONPointer;
  declare private noop: boolean;

  protected validate(patch: any) {
    if (!('from' in patch)) throw new InvalidPatchError("'from' member is required");
  }

  protected initialize(patch: any) {
    this.noop = false;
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
