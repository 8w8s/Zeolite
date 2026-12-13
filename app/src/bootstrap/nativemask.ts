/* Wrapped natives must read like natives. A Proxy prints as
   "function () { [native code] }" and a plain replacement prints its own
   source, so both are told apart from the real thing by one toString call.
   Wrappers register here and one patched Function.prototype.toString
   answers with the original's text. The patch is a method-shorthand
   function so it has no prototype, throws on new, and is itself masked. */
const seen = new WeakMap<object, string>();
let rts: ((this: unknown) => string) | null = null;

function install(): void {
  if (rts) return;
  const FP = Function.prototype;
  const nat = FP.toString;
  const patched = {
    toString(this: unknown): string {
      const s = typeof this === "function" ? seen.get(this) : undefined;
      return s === undefined ? nat.call(this) : s;
    },
  }.toString;
  seen.set(patched, "function toString() { [native code] }");
  Object.defineProperty(FP, "toString", { value: patched, writable: true, configurable: true, enumerable: false });
  rts = nat;
}

/* For Proxy wrappers: text only (name and length already pass through). */
export function mark<T extends object>(wrapper: T, original: unknown): T {
  try {
    install();
    if (typeof original === "function" && rts) seen.set(wrapper, seen.get(original) ?? rts.call(original));
  } catch {
    /* an odd realm keeps the unmasked wrapper */
  }
  return wrapper;
}

/* For plain replacement functions and getters: text, name and length. */
export function lookLike<T extends (...a: never[]) => unknown>(wrapper: T, original: unknown): T {
  mark(wrapper, original);
  try {
    const o = original as { name?: string; length?: number };
    Object.defineProperty(wrapper, "name", { value: o.name, configurable: true });
    Object.defineProperty(wrapper, "length", { value: o.length, configurable: true });
  } catch {
    /* keep the wrapper's own name */
  }
  return wrapper;
}

export function nativeProxy<T extends object>(target: T, handler: ProxyHandler<T>): T {
  return mark(new Proxy(target, handler), target);
}
