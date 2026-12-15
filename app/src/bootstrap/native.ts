type Fn = (...a: any[]) => any;

export function nativeMethod<T extends Fn>(fn: T, name: string, len: number, receiver: object): T {
  try {
    const bound = Function.prototype.bind.call(fn, receiver) as T;
    Object.defineProperties(bound, { name: { value: name }, length: { value: len } });
    return bound;
  } catch {
    return fn;
  }
}

export function nativeGetter(name: string, impl: (this: any) => unknown): (() => unknown) | null {
  try {
    const holder = { get [name](): unknown { return impl.call(this); } };
    const d = Object.getOwnPropertyDescriptor(holder, name);
    return d && typeof d.get === "function" ? d.get : null;
  } catch {
    return null;
  }
}
