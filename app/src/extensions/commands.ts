import type { ExtensionId, ExtensionRecord } from "./types";
import { openDb, idbGet, idbPut, STORE_COMMANDS } from "./idb";

export interface Command {
  name: string;
  description?: string;
  shortcut?: string;
}

export type CommandListener = (name: string) => void;
export type CommandChangeListener = () => void;

const MODIFIERS = new Set(["Ctrl", "Alt", "Shift", "Command", "MacCtrl"]);
const MAIN_MODIFIERS = new Set(["Ctrl", "Alt", "Command", "MacCtrl"]);
const KEY_RE =
  /^(?:[A-Z0-9]|F(?:[1-9]|1[0-2])|Comma|Period|Home|End|PageUp|PageDown|Space|Insert|Delete|Up|Down|Left|Right|MediaNextTrack|MediaPlayPause|MediaPrevTrack|MediaStop)$/;

/* Firefox's shortcut grammar: modifiers then a key, joined by +. */
export function shortcutProblem(shortcut: string): string | null {
  if (shortcut === "") return null;
  const parts = shortcut.split("+").map((p) => p.trim());
  if (parts.length < 2 || parts.length > 4) return "expected modifiers and one key, joined by +";
  const key = parts[parts.length - 1];
  if (!KEY_RE.test(key)) return "unknown key: " + key;
  const mods = parts.slice(0, -1);
  if (new Set(mods).size !== mods.length) return "a modifier is repeated";
  for (const m of mods) {
    if (!MODIFIERS.has(m)) return "unknown modifier: " + m;
  }
  if (!mods.some((m) => MAIN_MODIFIERS.has(m))) {
    return "at least one of Ctrl, Alt, Command or MacCtrl is required";
  }
  return null;
}

function isObj(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function onMac(): boolean {
  try {
    return /Mac/i.test(navigator.userAgent);
  } catch {
    return false;
  }
}

interface ExtCommands {
  overrides: Record<string, string>;
  loading: Promise<Record<string, string>> | null;
  loaded: boolean;
  commands: Set<CommandListener>;
  changed: Set<CommandChangeListener>;
}

interface ManifestCommand {
  name: string;
  description?: string;
  shortcut?: string;
}

export class CommandRegistry {
  private readonly exts = new Map<ExtensionId, ExtCommands>();
  private readonly inflight = new Set<Promise<void>>();
  private hydrated = false;

  private ext(id: ExtensionId): ExtCommands {
    let s = this.exts.get(id);
    if (!s) {
      s = { overrides: {}, loading: null, loaded: false, commands: new Set(), changed: new Set() };
      this.exts.set(id, s);
    }
    return s;
  }

  private async ensure(id: ExtensionId): Promise<ExtCommands> {
    const s = this.ext(id);
    if (s.loaded) return s;
    if (!s.loading) {
      s.loading = (async () => {
        try {
          const db = await openDb();
          const raw = await idbGet(db, STORE_COMMANDS, id);
          if (isObj(raw)) {
            for (const [k, v] of Object.entries(raw)) {
              if (typeof v === "string") s.overrides[k] = v;
            }
          }
        } catch {
        }
        s.loaded = true;
        return s.overrides;
      })();
    }
    await s.loading;
    return s;
  }

  manifestCommands(ext: ExtensionRecord): ManifestCommand[] {
    const raw = ext.manifest.commands;
    if (!isObj(raw)) return [];
    const mac = onMac();
    const out: ManifestCommand[] = [];
    for (const name of Object.keys(raw)) {
      const c = raw[name];
      if (!isObj(c)) continue;
      const cmd: ManifestCommand = { name };
      if (typeof c.description === "string") cmd.description = c.description;
      const key = isObj(c.suggested_key) ? c.suggested_key : null;
      if (key) {
        const macKey = key.mac;
        const def = key.default;
        const pick = mac && typeof macKey === "string" ? macKey : def;
        if (typeof pick === "string" && pick !== "") cmd.shortcut = pick;
      }
      out.push(cmd);
    }
    return out;
  }

  async getAll(ext: ExtensionRecord): Promise<Command[]> {
    const s = await this.ensure(ext.id);
    return this.manifestCommands(ext).map((c) => {
      const override = s.overrides[c.name];
      if (override === undefined) return { ...c };
      const out: Command = { name: c.name };
      if (c.description !== undefined) out.description = c.description;
      if (override !== "") out.shortcut = override;
      return out;
    });
  }

  private knownName(ext: ExtensionRecord, name: unknown): string {
    if (typeof name !== "string" || name.length === 0) {
      throw new Error("zeolite: commands: name must be a non-empty string");
    }
    const have = this.manifestCommands(ext).some((c) => c.name === name);
    if (!have) throw new Error("zeolite: commands: the manifest declares no command named " + name);
    return name;
  }

  async update(ext: ExtensionRecord, input: unknown): Promise<void> {
    if (!isObj(input)) throw new Error("zeolite: commands.update: expected {name, shortcut}");
    const name = this.knownName(ext, input.name);
    if (typeof input.shortcut !== "string") {
      throw new Error("zeolite: commands.update: shortcut must be a string");
    }
    const problem = shortcutProblem(input.shortcut);
    if (problem) throw new Error("zeolite: commands.update: " + problem);
    const s = await this.ensure(ext.id);
    s.overrides[name] = input.shortcut;
    this.persist(ext.id, s);
    this.fireChanged(s);
  }

  async reset(ext: ExtensionRecord, nameInput: unknown): Promise<void> {
    const name = this.knownName(ext, nameInput);
    const s = await this.ensure(ext.id);
    if (!(name in s.overrides)) return;
    delete s.overrides[name];
    this.persist(ext.id, s);
    this.fireChanged(s);
  }

  onCommand(id: ExtensionId, l: CommandListener): () => void {
    const s = this.ext(id);
    s.commands.add(l);
    return () => {
      s.commands.delete(l);
    };
  }

  onChanged(id: ExtensionId, l: CommandChangeListener): () => void {
    const s = this.ext(id);
    s.changed.add(l);
    return () => {
      s.changed.delete(l);
    };
  }

  private fireChanged(s: ExtCommands): void {
    for (const l of [...s.changed]) {
      try {
        l();
      } catch {
      }
    }
  }

  private persist(id: ExtensionId, s: ExtCommands): void {
    const p = openDb()
      .then((db) => idbPut(db, STORE_COMMANDS, id, { ...s.overrides }))
      .catch(() => undefined);
    this.inflight.add(p);
    void p.finally(() => {
      this.inflight.delete(p);
    });
  }

  async flushForTests(): Promise<void> {
    while (this.inflight.size > 0) await Promise.all([...this.inflight]);
  }

  resetForTests(): void {
    this.exts.clear();
    this.hydrated = false;
  }
}

export const COMMANDS = new CommandRegistry();
