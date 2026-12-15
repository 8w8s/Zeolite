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

export function nativeFn<T extends Fn>(fn: T, name: string, len: number): T {
  try {
    const holder: Record<string, any> = { [name](this: any, ...a: any[]) { return fn.apply(this, a); } };
    const m = holder[name] as T;
    Object.defineProperties(m, { name: { value: name }, length: { value: len } });
    return new Proxy(m, {}) as T;
  } catch {
    return fn;
  }
}

export function nativeValue<T>(v: T, name: string, len: number): T {
  try {
    const f = v as unknown as Fn;
    Object.defineProperties(f, { name: { value: name }, length: { value: len } });
    return new Proxy(v as unknown as object, {}) as unknown as T;
  } catch {
    return v;
  }
}

export function nativeGetter(name: string, impl: (this: any) => unknown, full?: string): (() => unknown) | null {
  try {
    const holder: Record<string, any> = { get [name]() { return impl.call(this); } };
    const d = Object.getOwnPropertyDescriptor(holder, name);
    const g = d ? d.get : undefined;
    if (typeof g !== "function") return null;
    Object.defineProperty(g, "name", { value: full || "get " + name });
    return new Proxy(g, {}) as () => unknown;
  } catch {
    return null;
  }
}

export function nativeSetter(name: string, impl: (this: any, v: any) => void, full?: string): ((v: any) => void) | null {
  try {
    const holder: Record<string, any> = { set [name](v: any) { impl.call(this, v); } };
    const d = Object.getOwnPropertyDescriptor(holder, name);
    const s = d ? d.set : undefined;
    if (typeof s !== "function") return null;
    Object.defineProperty(s, "name", { value: full || "set " + name });
    return new Proxy(s, {}) as (v: any) => void;
  } catch {
    return null;
  }
}
