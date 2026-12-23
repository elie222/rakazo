import { z } from "zod";
import { localMcpServer } from "./local-mcp-protocol.js";

/** Sessions remembered as started, so a lost one is reported once instead of silently replaced. */
const MAX_STARTED = 1_000;

const approval = localMcpServer.extend({
  userId: z.string(),
  spaceId: z.string(),
  configPath: z.string(),
  /** The server's own key in that config, as written there. */
  entry: z.string(),
  salt: z.string(),
  digest: z.string(),
});
export type LocalMcpApproval = z.infer<typeof approval>;

const state = z.object({ approvals: z.array(approval), started: z.array(z.string()) });
type LocalMcpState = z.infer<typeof state>;

/** App-private storage for one paired server. The desktop encrypts what it is given. */
export interface LocalMcpStorage {
  read(): Promise<string | null>;
  write(contents: string): Promise<void>;
}

/** Approvals and started sessions. A change counts only once it is saved. */
export function createLocalMcpStore(storage: LocalMcpStorage) {
  let loaded: Promise<LocalMcpState> | undefined;
  let current: LocalMcpState = { approvals: [], started: [] };
  let writes: Promise<unknown> = Promise.resolve();

  async function read(): Promise<LocalMcpState> {
    const raw = await storage.read();
    if (raw === null) return current;
    try {
      // Unreadable state grants nothing: the person approves again.
      current = state.safeParse(JSON.parse(raw)).data ?? current;
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
    }
    return current;
  }

  async function load(): Promise<LocalMcpState> {
    loaded ??= read();
    try {
      await loaded;
    } catch (error) {
      loaded = undefined;
      throw error;
    }
    return current;
  }

  function update(change: (state: LocalMcpState) => LocalMcpState): Promise<void> {
    const save = writes.then(async () => {
      const next = change(await load());
      if (next === current) return;
      await storage.write(JSON.stringify(next));
      current = next;
    });
    // Its caller hears of a failed save; the next one starts either way.
    writes = Promise.allSettled([save]);
    return save;
  }

  return {
    /** Read without waiting, so nothing can come between this and starting a server. */
    isApproved: (id: string) => current.approvals.some((item) => item.id === id),
    async approvals() {
      return (await load()).approvals;
    },
    save: (saved: LocalMcpApproval, replacing: ReadonlySet<string>) =>
      update((state) => ({
        ...state,
        approvals: [...state.approvals.filter(({ id }) => !replacing.has(id)), saved],
      })),
    setTools: (id: string, tools: LocalMcpApproval["tools"]) =>
      update((state) => ({
        ...state,
        approvals: state.approvals.map((item) => (item.id === id ? { ...item, tools } : item)),
      })),
    remove: (id: string) =>
      update((state) => ({
        ...state,
        approvals: state.approvals.filter((item) => item.id !== id),
      })),
    async wasStarted(key: string) {
      return (await load()).started.includes(key);
    },
    markStarted: (key: string) =>
      update((state) =>
        state.started.includes(key)
          ? state
          : { ...state, started: [...state.started, key].slice(-MAX_STARTED) },
      ),
    clearStarted: (key: string) =>
      update((state) =>
        state.started.includes(key)
          ? { ...state, started: state.started.filter((item) => item !== key) }
          : state,
      ),
  };
}
