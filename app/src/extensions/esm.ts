import { normalizeExtensionPath } from "./origin";

export interface TransformedModule {
  code: string;
  deps: string[];
}

const REGEX_PREV_KEYWORDS = new Set([
  "return", "case", "throw", "in", "of", "typeof", "void", "delete",
  "new", "else", "do", "yield", "await", "export", "default",
]);

function isIdentStart(ch: number): boolean {
  return (
    (ch >= 65 && ch <= 90) ||
    (ch >= 97 && ch <= 122) ||
    ch === 95 ||
    ch === 36 ||
    ch >= 128
  );
}

function isIdentPart(ch: number): boolean {
  return isIdentStart(ch) || (ch >= 48 && ch <= 57);
}

function isWs(ch: number): boolean {
  return ch === 32 || ch === 9 || ch === 10 || ch === 13 || ch === 12 || ch === 11;
}

function skipWsAndComments(src: string, pos: number): number {
  const n = src.length;
  while (pos < n) {
    const ch = src.charCodeAt(pos);
    if (isWs(ch)) {
      pos++;
    } else if (ch === 47 && src.charCodeAt(pos + 1) === 47) {
      pos += 2;
      while (pos < n && src.charCodeAt(pos) !== 10 && src.charCodeAt(pos) !== 13) pos++;
    } else if (ch === 47 && src.charCodeAt(pos + 1) === 42) {
      pos += 2;
      while (pos + 1 < n && !(src.charCodeAt(pos) === 42 && src.charCodeAt(pos + 1) === 47)) pos++;
      pos = Math.min(n, pos + 2);
    } else {
      break;
    }
  }
  return pos;
}

function skipString(src: string, pos: number): number {
  const q = src.charCodeAt(pos);
  const n = src.length;
  pos++;
  while (pos < n) {
    const ch = src.charCodeAt(pos);
    if (ch === 92) {
      pos += 2;
      continue;
    }
    if (ch === q) return pos + 1;
    pos++;
  }
  return n;
}

function skipRegex(src: string, pos: number): number {
  const n = src.length;
  let inClass = false;
  pos++;
  while (pos < n) {
    const ch = src.charCodeAt(pos);
    if (ch === 92) {
      pos += 2;
      continue;
    }
    if (ch === 91) inClass = true;
    else if (ch === 93) inClass = false;
    else if (ch === 47 && !inClass) {
      pos++;
      while (pos < n && isIdentPart(src.charCodeAt(pos))) pos++;
      return pos;
    } else if (ch === 10 || ch === 13) {
      return pos;
    }
    pos++;
  }
  return n;
}

function readIdent(src: string, pos: number): { ident: string; end: number } | null {
  if (pos >= src.length || !isIdentStart(src.charCodeAt(pos))) return null;
  let end = pos + 1;
  while (end < src.length && isIdentPart(src.charCodeAt(end))) end++;
  return { ident: src.slice(pos, end), end };
}

function readStringLiteral(src: string, pos: number): { value: string; end: number } | null {
  const q = src.charCodeAt(pos);
  if (q !== 34 && q !== 39) return null;
  const end = skipString(src, pos);
  try {
    const raw = src.slice(pos + 1, end - 1);
    const value = raw.replace(/\\(.)/g, "$1");
    return { value, end };
  } catch {
    return null;
  }
}

export function resolveModulePath(fromPath: string, spec: string): string {
  const clean = spec.split("?")[0].split("#")[0];
  if (clean.startsWith("/")) {
    return normalizeExtensionPath(clean) ?? clean;
  }
  const base = fromPath.startsWith("/") ? fromPath : "/" + fromPath;
  const resolved = new URL(clean, "https://zl.ext" + base).pathname;
  return normalizeExtensionPath(resolved) ?? resolved;
}

interface SpecPair {
  imported: string;
  local: string;
}

function parseBraceSpecifiers(src: string, pos: number): { pairs: SpecPair[]; end: number } | null {
  if (src.charCodeAt(pos) !== 123) return null;
  pos++;
  const pairs: SpecPair[] = [];
  const n = src.length;
  while (pos < n) {
    pos = skipWsAndComments(src, pos);
    if (src.charCodeAt(pos) === 125) return { pairs, end: pos + 1 };
    const first = readIdent(src, pos) ?? (() => {
      const s = readStringLiteral(src, pos);
      return s ? { ident: s.value, end: s.end } : null;
    })();
    if (!first) return null;
    pos = skipWsAndComments(src, first.end);
    let imported = first.ident;
    let local = first.ident;
    const kw = readIdent(src, pos);
    if (kw && kw.ident === "as") {
      pos = skipWsAndComments(src, kw.end);
      const second = readIdent(src, pos) ?? (() => {
        const s = readStringLiteral(src, pos);
        return s ? { ident: s.value, end: s.end } : null;
      })();
      if (!second) return null;
      local = second.ident;
      pos = skipWsAndComments(src, second.end);
    }
    pairs.push({ imported, local });
    if (src.charCodeAt(pos) === 44) pos++;
    else if (src.charCodeAt(pos) === 125) return { pairs, end: pos + 1 };
    else return null;
  }
  return null;
}

function extractBindingNames(src: string, pos: number): { names: string[]; end: number } {
  const names: string[] = [];
  const n = src.length;
  let depth = 0;
  let inInit = false;

  const parsePattern = (p: number): number => {
    p = skipWsAndComments(src, p);
    const ch = src.charCodeAt(p);
    if (ch === 123) {
      p++;
      while (p < n) {
        p = skipWsAndComments(src, p);
        if (src.charCodeAt(p) === 125) return p + 1;
        if (src.startsWith("...", p)) {
          p = skipWsAndComments(src, p + 3);
          const id = readIdent(src, p);
          if (id) { names.push(id.ident); p = id.end; }
          p = skipWsAndComments(src, p);
          if (src.charCodeAt(p) === 44) p++;
          continue;
        }
        const key = readIdent(src, p);
        if (!key) break;
        p = skipWsAndComments(src, key.end);
        if (src.charCodeAt(p) === 58) {
          p = parsePattern(p + 1);
        } else {
          names.push(key.ident);
        }
        p = skipWsAndComments(src, p);
        if (src.charCodeAt(p) === 61) {
          p = skipExpr(p + 1, 125);
        }
        p = skipWsAndComments(src, p);
        if (src.charCodeAt(p) === 44) p++;
      }
      return p;
    }
    if (ch === 91) {
      p++;
      while (p < n) {
        p = skipWsAndComments(src, p);
        if (src.charCodeAt(p) === 93) return p + 1;
        if (src.charCodeAt(p) === 44) { p++; continue; }
        if (src.startsWith("...", p)) p = skipWsAndComments(src, p + 3);
        p = parsePattern(p);
        p = skipWsAndComments(src, p);
        if (src.charCodeAt(p) === 61) {
          p = skipExpr(p + 1, 93);
        }
        p = skipWsAndComments(src, p);
        if (src.charCodeAt(p) === 44) p++;
      }
      return p;
    }
    const id = readIdent(src, p);
    if (id) {
      names.push(id.ident);
      return id.end;
    }
    return p;
  };

  const skipExpr = (p: number, stopChar: number): number => {
    let d = 0;
    while (p < n) {
      const c = src.charCodeAt(p);
      if (c === 34 || c === 39) { p = skipString(src, p); continue; }
      if (c === 96) { p = skipTemplate(src, p); continue; }
      if (c === 47 && (src.charCodeAt(p + 1) === 47 || src.charCodeAt(p + 1) === 42)) {
        p = skipWsAndComments(src, p);
        continue;
      }
      if (c === 40 || c === 91 || c === 123) { d++; p++; continue; }
      if (c === 41 || c === 93 || c === 125) {
        if (d === 0 && c === stopChar) return p;
        if (d === 0) return p;
        d--;
        p++;
        continue;
      }
      if (d === 0 && (c === 44 || c === 59)) return p;
      p++;
    }
    return p;
  };

  while (pos < n) {
    pos = parsePattern(pos);
    pos = skipWsAndComments(src, pos);
    const ch = src.charCodeAt(pos);
    if (ch === 61) {
      inInit = true;
      pos++;
      depth = 0;
      while (pos < n) {
        const c = src.charCodeAt(pos);
        if (c === 34 || c === 39) { pos = skipString(src, pos); continue; }
        if (c === 96) { pos = skipTemplate(src, pos); continue; }
        if (c === 47 && (src.charCodeAt(pos + 1) === 47 || src.charCodeAt(pos + 1) === 42)) {
          pos = skipWsAndComments(src, pos);
          continue;
        }
        if (c === 40 || c === 91 || c === 123) { depth++; pos++; continue; }
        if (c === 41 || c === 93 || c === 125) {
          if (depth > 0) depth--;
          pos++;
          continue;
        }
        if (depth === 0 && (c === 44 || c === 59)) break;
        if (depth === 0 && (c === 10 || c === 13)) {
          const next = skipWsAndComments(src, pos);
          const nextId = readIdent(src, next);
          if (
            nextId &&
            (nextId.ident === "export" || nextId.ident === "import" || nextId.ident === "const" ||
              nextId.ident === "let" || nextId.ident === "var" || nextId.ident === "function" ||
              nextId.ident === "class" || nextId.ident === "async")
          ) {
            break;
          }
        }
        pos++;
      }
      inInit = false;
    }
    void inInit;
    pos = skipWsAndComments(src, pos);
    if (src.charCodeAt(pos) === 44) {
      pos++;
      continue;
    }
    break;
  }
  return { names, end: pos };
}

function skipTemplate(src: string, pos: number): number {
  const n = src.length;
  pos++;
  while (pos < n) {
    const ch = src.charCodeAt(pos);
    if (ch === 92) { pos += 2; continue; }
    if (ch === 96) return pos + 1;
    if (ch === 36 && src.charCodeAt(pos + 1) === 123) {
      pos += 2;
      let d = 1;
      let prevTok = "";
      let prevChar = "{";
      while (pos < n && d > 0) {
        const c = src.charCodeAt(pos);
        if (isWs(c)) { pos++; continue; }
        if (c === 34 || c === 39) { pos = skipString(src, pos); prevTok = ""; prevChar = '"'; continue; }
        if (c === 96) { pos = skipTemplate(src, pos); prevTok = ""; prevChar = "`"; continue; }
        if (c === 47 && (src.charCodeAt(pos + 1) === 47 || src.charCodeAt(pos + 1) === 42)) {
          pos = skipWsAndComments(src, pos);
          continue;
        }
        if (c === 47) {
          const canRegex =
            REGEX_PREV_KEYWORDS.has(prevTok) ||
            "(=,:;[!&|?{}+-~*%^<>".includes(prevChar);
          if (canRegex) {
            pos = skipRegex(src, pos);
            prevTok = "";
            prevChar = "/";
            continue;
          }
          pos++;
          prevTok = "";
          prevChar = "/";
          continue;
        }
        if (c === 123) { d++; pos++; prevTok = ""; prevChar = "{"; continue; }
        if (c === 125) { d--; pos++; prevTok = ""; prevChar = "}"; continue; }
        if (isIdentStart(c)) {
          const id = readIdent(src, pos)!;
          pos = id.end;
          prevTok = id.ident;
          prevChar = "a";
          continue;
        }
        prevTok = "";
        prevChar = src[pos];
        pos++;
      }
      continue;
    }
    pos++;
  }
  return n;
}

export function extractTopLevelFunctions(src: string): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const n = src.length;
  let pos = 0;
  let braceDepth = 0;
  let parenDepth = 0;
  let prevTok = "";
  let prevChar = ";";

  while (pos < n) {
    const ch = src.charCodeAt(pos);
    if (isWs(ch)) { pos++; continue; }
    if (ch === 47 && (src.charCodeAt(pos + 1) === 47 || src.charCodeAt(pos + 1) === 42)) {
      pos = skipWsAndComments(src, pos);
      continue;
    }
    if (ch === 34 || ch === 39) {
      pos = skipString(src, pos);
      prevTok = "";
      prevChar = '"';
      continue;
    }
    if (ch === 96) {
      pos = skipTemplate(src, pos);
      prevTok = "";
      prevChar = "`";
      continue;
    }
    if (ch === 47) {
      const canRegex =
        REGEX_PREV_KEYWORDS.has(prevTok) ||
        "(=,:;[!&|?{}+-~*%^<>".includes(prevChar);
      if (canRegex) {
        pos = skipRegex(src, pos);
        prevTok = "";
        prevChar = "/";
        continue;
      }
      pos++;
      prevTok = "";
      prevChar = "/";
      continue;
    }
    if (ch === 123) { braceDepth++; pos++; prevTok = ""; prevChar = "{"; continue; }
    if (ch === 125) { if (braceDepth > 0) braceDepth--; pos++; prevTok = ""; prevChar = "}"; continue; }
    if (ch === 40) { parenDepth++; pos++; prevTok = ""; prevChar = "("; continue; }
    if (ch === 41) { if (parenDepth > 0) parenDepth--; pos++; prevTok = ""; prevChar = ")"; continue; }

    if (isIdentStart(ch)) {
      const id = readIdent(src, pos)!;
      if (braceDepth === 0 && parenDepth === 0 && prevChar !== ".") {
        if (id.ident === "function" || id.ident === "async") {
          let p = skipWsAndComments(src, id.end);
          if (id.ident === "async") {
            const fnKw = readIdent(src, p);
            if (!fnKw || fnKw.ident !== "function") {
              pos = id.end;
              prevTok = id.ident;
              prevChar = "a";
              continue;
            }
            p = skipWsAndComments(src, fnKw.end);
          }
          if (src.charCodeAt(p) === 42) p = skipWsAndComments(src, p + 1);
          const fnName = readIdent(src, p);
          if (fnName) {
            const after = skipWsAndComments(src, fnName.end);
            if (src.charCodeAt(after) === 40 && !seen.has(fnName.ident)) {
              seen.add(fnName.ident);
              out.push(fnName.ident);
            }
          }
        }
      }
      pos = id.end;
      prevTok = id.ident;
      prevChar = "a";
      continue;
    }
    prevTok = "";
    prevChar = src[pos];
    pos++;
  }
  return out;
}

export function transformEsm(src: string, modulePath: string): TransformedModule {
  const deps: string[] = [];
  const depIdx = new Map<string, number>();
  const emittedDeps = new Set<number>();
  const addDep = (spec: string): number => {
    const resolved = resolveModulePath(modulePath, spec);
    let idx = depIdx.get(resolved);
    if (idx === undefined) {
      idx = deps.length;
      deps.push(resolved);
      depIdx.set(resolved, idx);
    }
    return idx;
  };

  const importPrologue: string[] = [];
  const ensureDepLoaded = (di: number): void => {
    if (emittedDeps.has(di)) return;
    emittedDeps.add(di);
    importPrologue.push(`const __m${di} = await __zl_req(${JSON.stringify(deps[di])});`);
  };
  const hoistedExports: string[] = [];
  const tailExports: string[] = [];
  let out = "";
  let last = 0;

  const n = src.length;
  let pos = 0;
  let braceDepth = 0;
  let prevTok = "";
  let prevChar = ";";

  while (pos < n) {
    const ch = src.charCodeAt(pos);
    if (isWs(ch)) { pos++; continue; }
    if (ch === 47 && (src.charCodeAt(pos + 1) === 47 || src.charCodeAt(pos + 1) === 42)) {
      pos = skipWsAndComments(src, pos);
      continue;
    }
    if (ch === 34 || ch === 39) {
      pos = skipString(src, pos);
      prevTok = "";
      prevChar = '"';
      continue;
    }
    if (ch === 96) {
      pos = skipTemplate(src, pos);
      prevTok = "";
      prevChar = "`";
      continue;
    }
    if (ch === 47) {
      const canRegex =
        REGEX_PREV_KEYWORDS.has(prevTok) ||
        "(=,:;[!&|?{}+-~*%^<>".includes(prevChar);
      if (canRegex) {
        pos = skipRegex(src, pos);
        prevTok = "";
        prevChar = "/";
        continue;
      }
      pos++;
      prevTok = "";
      prevChar = "/";
      continue;
    }
    if (ch === 123) { braceDepth++; pos++; prevTok = ""; prevChar = "{"; continue; }
    if (ch === 125) { if (braceDepth > 0) braceDepth--; pos++; prevTok = ""; prevChar = "}"; continue; }

    if (isIdentStart(ch)) {
      const id = readIdent(src, pos)!;

      // Dynamic import(...) anywhere (not property access .import(...))
      if (id.ident === "import" && prevChar !== ".") {
        const next = skipWsAndComments(src, id.end);
        if (src.charCodeAt(next) === 40) {
          out += src.slice(last, pos) + "__zl_dyn";
          last = id.end;
          pos = id.end;
          prevTok = "__zl_dyn";
          prevChar = "a";
          continue;
        }
      }

      // Top-level static import
      if (braceDepth === 0 && id.ident === "import" && prevChar !== ".") {
        let p = skipWsAndComments(src, id.end);
        // import 'spec';
        const directStr = readStringLiteral(src, p);
        if (directStr) {
          const di = addDep(directStr.value);
          p = skipWsAndComments(src, directStr.end);
          if (src.charCodeAt(p) === 59) p++;
          ensureDepLoaded(di);
          out += src.slice(last, pos);
          last = p;
          pos = p;
          prevTok = "";
          prevChar = ";";
          continue;
        }

        let defName: string | null = null;
        let nsName: string | null = null;
        let named: SpecPair[] = [];

        if (src.charCodeAt(p) === 42) {
          p = skipWsAndComments(src, p + 1);
          const asKw = readIdent(src, p);
          if (asKw?.ident === "as") {
            p = skipWsAndComments(src, asKw.end);
            const alias = readIdent(src, p);
            if (alias) { nsName = alias.ident; p = skipWsAndComments(src, alias.end); }
          }
        } else if (src.charCodeAt(p) === 123) {
          const br = parseBraceSpecifiers(src, p);
          if (br) { named = br.pairs; p = skipWsAndComments(src, br.end); }
        } else {
          const defId = readIdent(src, p);
          if (defId) {
            defName = defId.ident;
            p = skipWsAndComments(src, defId.end);
            if (src.charCodeAt(p) === 44) {
              p = skipWsAndComments(src, p + 1);
              if (src.charCodeAt(p) === 42) {
                p = skipWsAndComments(src, p + 1);
                const asKw = readIdent(src, p);
                if (asKw?.ident === "as") {
                  p = skipWsAndComments(src, asKw.end);
                  const alias = readIdent(src, p);
                  if (alias) { nsName = alias.ident; p = skipWsAndComments(src, alias.end); }
                }
              } else if (src.charCodeAt(p) === 123) {
                const br = parseBraceSpecifiers(src, p);
                if (br) { named = br.pairs; p = skipWsAndComments(src, br.end); }
              }
            }
          }
        }

        const fromKw = readIdent(src, p);
        if (fromKw?.ident === "from") {
          p = skipWsAndComments(src, fromKw.end);
          const specStr = readStringLiteral(src, p);
          if (specStr) {
            const di = addDep(specStr.value);
            p = skipWsAndComments(src, specStr.end);
            if (src.charCodeAt(p) === 59) p++;
            ensureDepLoaded(di);
            if (defName) {
              importPrologue.push(
                `Object.defineProperty(__zl_imp, ${JSON.stringify(defName)}, { configurable: true, enumerable: true, get: () => __m${di}.default });`,
              );
            }
            if (nsName) {
              importPrologue.push(
                `Object.defineProperty(__zl_imp, ${JSON.stringify(nsName)}, { configurable: true, enumerable: true, get: () => __m${di} });`,
              );
            }
            for (const pair of named) {
              importPrologue.push(
                `Object.defineProperty(__zl_imp, ${JSON.stringify(pair.local)}, { configurable: true, enumerable: true, get: () => __m${di}[${JSON.stringify(pair.imported)}] });`,
              );
            }
            out += src.slice(last, pos);
            last = p;
            pos = p;
            prevTok = "";
            prevChar = ";";
            continue;
          }
        }
      }

      // Top-level export
      if (braceDepth === 0 && id.ident === "export" && prevChar !== ".") {
        let p = skipWsAndComments(src, id.end);

        // export * [as ns] from 'spec';
        if (src.charCodeAt(p) === 42) {
          p = skipWsAndComments(src, p + 1);
          let nsAlias: string | null = null;
          let kw = readIdent(src, p);
          if (kw?.ident === "as") {
            p = skipWsAndComments(src, kw.end);
            const alias = readIdent(src, p);
            if (alias) { nsAlias = alias.ident; p = skipWsAndComments(src, alias.end); }
            kw = readIdent(src, p);
          }
          if (kw?.ident === "from") {
            p = skipWsAndComments(src, kw.end);
            const specStr = readStringLiteral(src, p);
            if (specStr) {
              const di = addDep(specStr.value);
              p = skipWsAndComments(src, specStr.end);
              if (src.charCodeAt(p) === 59) p++;
              ensureDepLoaded(di);
              if (nsAlias) {
                hoistedExports.push(
                  `Object.defineProperty(__zl_exp, ${JSON.stringify(nsAlias)}, { configurable: true, enumerable: true, get: () => __m${di} });`,
                );
              } else {
                importPrologue.push(
                  `for (const __k of Object.keys(__m${di})) { if (__k !== "default") Object.defineProperty(__zl_exp, __k, { configurable: true, enumerable: true, get: () => __m${di}[__k] }); }`,
                );
              }
              out += src.slice(last, pos);
              last = p;
              pos = p;
              prevTok = "";
              prevChar = ";";
              continue;
            }
          }
        }

        // export { ... } [from 'spec'];
        if (src.charCodeAt(p) === 123) {
          const br = parseBraceSpecifiers(src, p);
          if (br) {
            p = skipWsAndComments(src, br.end);
            const fromKw = readIdent(src, p);
            if (fromKw?.ident === "from") {
              p = skipWsAndComments(src, fromKw.end);
              const specStr = readStringLiteral(src, p);
              if (specStr) {
                const di = addDep(specStr.value);
                p = skipWsAndComments(src, specStr.end);
                if (src.charCodeAt(p) === 59) p++;
                ensureDepLoaded(di);
                for (const pair of br.pairs) {
                  hoistedExports.push(
                    `Object.defineProperty(__zl_exp, ${JSON.stringify(pair.local)}, { configurable: true, enumerable: true, get: () => __m${di}[${JSON.stringify(pair.imported)}] });`,
                  );
                }
                out += src.slice(last, pos);
                last = p;
                pos = p;
                prevTok = "";
                prevChar = ";";
                continue;
              }
            } else {
              if (src.charCodeAt(p) === 59) p++;
              for (const pair of br.pairs) {
                tailExports.push(
                  `Object.defineProperty(__zl_exp, ${JSON.stringify(pair.local)}, { configurable: true, enumerable: true, get: () => ${pair.imported} });`,
                );
              }
              out += src.slice(last, pos);
              last = p;
              pos = p;
              prevTok = "";
              prevChar = ";";
              continue;
            }
          }
        }

        const nextKw = readIdent(src, p);
        if (nextKw) {
          // export default ...
          if (nextKw.ident === "default") {
            const afterDef = skipWsAndComments(src, nextKw.end);
            const declKw = readIdent(src, afterDef);
            let namedFnOrClass: string | null = null;
            let isHoistedFn = false;
            if (declKw && (declKw.ident === "function" || declKw.ident === "async" || declKw.ident === "class")) {
              let dp = skipWsAndComments(src, declKw.end);
              if (declKw.ident === "async") {
                const fn2 = readIdent(src, dp);
                if (fn2?.ident === "function") {
                  dp = skipWsAndComments(src, fn2.end);
                  if (src.charCodeAt(dp) === 42) dp = skipWsAndComments(src, dp + 1);
                  const nm = readIdent(src, dp);
                  if (nm) { namedFnOrClass = nm.ident; isHoistedFn = true; }
                }
              } else if (declKw.ident === "function") {
                if (src.charCodeAt(dp) === 42) dp = skipWsAndComments(src, dp + 1);
                const nm = readIdent(src, dp);
                if (nm) { namedFnOrClass = nm.ident; isHoistedFn = true; }
              } else {
                const nm = readIdent(src, dp);
                if (nm && nm.ident !== "extends") namedFnOrClass = nm.ident;
              }
            }
            if (namedFnOrClass) {
              const targetList = isHoistedFn ? hoistedExports : tailExports;
              targetList.push(
                `Object.defineProperty(__zl_exp, "default", { configurable: true, enumerable: true, get: () => ${namedFnOrClass} });`,
              );
              out += src.slice(last, pos);
              last = afterDef;
              pos = afterDef;
              prevTok = "";
              prevChar = ";";
              continue;
            }
            tailExports.push(
              `Object.defineProperty(__zl_exp, "default", { configurable: true, enumerable: true, get: () => __zl_default });`,
            );
            out += src.slice(last, pos) + "const __zl_default = ";
            last = afterDef;
            pos = afterDef;
            prevTok = "=";
            prevChar = "=";
            continue;
          }

          // export [async] function [*] name ...
          if (nextKw.ident === "function" || nextKw.ident === "async") {
            let dp = skipWsAndComments(src, nextKw.end);
            let ok = nextKw.ident === "function";
            if (!ok) {
              const fn2 = readIdent(src, dp);
              if (fn2?.ident === "function") {
                ok = true;
                dp = skipWsAndComments(src, fn2.end);
              }
            }
            if (ok) {
              if (src.charCodeAt(dp) === 42) dp = skipWsAndComments(src, dp + 1);
              const fnName = readIdent(src, dp);
              if (fnName) {
                hoistedExports.push(
                  `Object.defineProperty(__zl_exp, ${JSON.stringify(fnName.ident)}, { configurable: true, enumerable: true, get: () => ${fnName.ident} });`,
                );
                out += src.slice(last, pos);
                last = p;
                pos = p;
                prevTok = "";
                prevChar = ";";
                continue;
              }
            }
          }

          // export class Name ...
          if (nextKw.ident === "class") {
            const dp = skipWsAndComments(src, nextKw.end);
            const clsName = readIdent(src, dp);
            if (clsName) {
              tailExports.push(
                `Object.defineProperty(__zl_exp, ${JSON.stringify(clsName.ident)}, { configurable: true, enumerable: true, get: () => ${clsName.ident} });`,
              );
              out += src.slice(last, pos);
              last = p;
              pos = p;
              prevTok = "";
              prevChar = ";";
              continue;
            }
          }

          // export const/let/var ...
          if (nextKw.ident === "const" || nextKw.ident === "let" || nextKw.ident === "var") {
            const bindings = extractBindingNames(src, nextKw.end);
            for (const nm of bindings.names) {
              tailExports.push(
                `Object.defineProperty(__zl_exp, ${JSON.stringify(nm)}, { configurable: true, enumerable: true, get: () => ${nm} });`,
              );
            }
            out += src.slice(last, pos);
            last = p;
            pos = p;
            prevTok = "";
            prevChar = ";";
            continue;
          }
        }
      }

      pos = id.end;
      prevTok = id.ident;
      prevChar = "a";
      continue;
    }

    prevTok = "";
    prevChar = src[pos];
    pos++;
  }

  out += src.slice(last);

  // Define hoisted function exports first (for circular imports), then await deps, then run body
  const combined =
    hoistedExports.join("\n") +
    (hoistedExports.length ? "\n" : "") +
    importPrologue.join("\n") +
    (importPrologue.length ? "\n" : "") +
    out +
    "\n" +
    tailExports.join("\n");

  return { code: combined, deps };
}

export interface EsmLoaderDeps {
  loadFile: (path: string) => Promise<string | null>;
  sandboxSelf: object;
}

type ModuleBodyFn = (
  req: (path: string) => Promise<Record<string, unknown>>,
  exp: Record<string, unknown>,
  dyn: (spec: string) => Promise<Record<string, unknown>>,
) => Promise<void>;

type OuterFactory = (
  sandboxSelf: object,
  imp: Record<string, unknown>,
) => ModuleBodyFn;

export class EsmModuleLoader {
  private readonly compiled = new Map<string, { factory: OuterFactory; deps: string[] }>();
  private readonly exportsCache = new Map<string, Record<string, unknown>>();
  private readonly runPromises = new Map<string, Promise<Record<string, unknown>>>();
  private readonly executing = new Set<string>();

  constructor(private readonly opts: EsmLoaderDeps) {}

  async preload(entryPaths: string[]): Promise<void> {
    const seen = new Set<string>();
    const loadOne = async (rawPath: string): Promise<void> => {
      const path = normalizeExtensionPath(rawPath.startsWith("/") ? rawPath : "/" + rawPath) ?? rawPath;
      if (seen.has(path) || this.compiled.has(path)) return;
      seen.add(path);
      const src = await this.opts.loadFile(path);
      if (src === null) {
        throw new Error("background module missing from package: " + path);
      }
      const transformed = transformEsm(src, path);
      const factory = new Function(
        "__zl_self",
        "__zl_imp",
        "with (__zl_self) { with (__zl_imp) { return async function(__zl_req, __zl_exp, __zl_dyn) { \"use strict\";\n" +
          transformed.code +
          "\n}; } }",
      ) as OuterFactory;
      this.compiled.set(path, { factory, deps: transformed.deps });
      await Promise.all(transformed.deps.map((d) => loadOne(d)));
    };
    await Promise.all(entryPaths.map((p) => loadOne(p)));
  }

  execute(rawPath: string): Promise<Record<string, unknown>> {
    const path = normalizeExtensionPath(rawPath.startsWith("/") ? rawPath : "/" + rawPath) ?? rawPath;
    let exp = this.exportsCache.get(path);
    if (!exp) {
      exp = Object.create(null) as Record<string, unknown>;
      Object.defineProperty(exp, Symbol.toStringTag, { value: "Module" });
      this.exportsCache.set(path, exp);
    }
    const existing = this.runPromises.get(path);
    if (existing) {
      // Break circular dependency await deadlocks by returning live exports object immediately
      return this.executing.has(path) ? Promise.resolve(exp) : existing;
    }

    const mod = this.compiled.get(path);
    if (!mod) {
      return Promise.reject(new Error("background module not preloaded: " + path));
    }

    const imp = Object.create(null) as Record<string, unknown>;
    const body = mod.factory(this.opts.sandboxSelf, imp);
    const req = (depPath: string): Promise<Record<string, unknown>> => this.execute(depPath);
    const dyn = async (spec: string): Promise<Record<string, unknown>> => {
      const target = resolveModulePath(path, spec);
      await this.preload([target]);
      return this.execute(target);
    };

    this.executing.add(path);
    const p = Promise.resolve()
      .then(() => body.call(undefined, req, exp!, dyn))
      .then(() => exp!)
      .finally(() => {
        this.executing.delete(path);
      });
    this.runPromises.set(path, p);
    return p;
  }

  async run(entryPaths: string[]): Promise<void> {
    await this.preload(entryPaths);
    for (const p of entryPaths) await this.execute(p);
  }
}
