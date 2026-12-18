/**
 * Muninn's server/RPC access from the Psychoscript window half. The typed
 * `ctx.client` of the old Electron SDK is gone; its calls map onto the host
 * `Server` service: plugin RPC through `RpcAsync("muninn", …)` (the contract
 * in `src/rpc.ts`, unchanged), and the SDK's REST reads through
 * `RequestAsync` GETs with the same paths the generated client uses.
 */
import type { ServerService } from "./host"

interface ListedProject {
  id: string
  canonical: string
}

interface ListedSessionRow {
  id: string
  directory: string
  parentID?: string
  outcome?: "failed" | "interrupted" | "succeeded"
  time: { busy?: number; idle?: number; archived?: number }
}

interface SessionPage {
  data: Array<{
    id: string
    location?: { directory?: string }
    parentID?: string
    outcome?: "failed" | "interrupted" | "succeeded"
    time?: { busy?: number; idle?: number; archived?: number }
  }>
  cursor?: { next?: string | null }
}

interface MessagePage {
  data: readonly unknown[]
  cursor?: { next?: string | null; previous?: string | null }
}

interface MuninnClient {
  /** One Muninn RPC method. Throws on a non-2xx answer, like the old client. */
  rpc<T>(method: string, input?: unknown): Promise<T>
  /** Session/project/worktree rows for cleanup occupancy and routing. */
  projectList(): Promise<ListedProject[]>
  sessionPage(projectID: string, cursor?: string): Promise<{ data: ListedSessionRow[]; next?: string }>
  worktreeList(projectID: string): Promise<string[]>
  /** The current VCS branch for a directory, or "" when unreadable. */
  vcsBranch(directory: string): Promise<string>
  /** Every message of a session, oldest first, in the projected shape the
   * extractor consumes (`{type:"user",text}` / `{type:"assistant",content}`). */
  sessionMessages(sessionID: string): Promise<readonly unknown[]>
  /** Provider IDs advertising a decision model (settings discovery). */
  decisionProviderIDs(): Promise<string[]>
  /** A session's current directory from the server (post-move verification). */
  sessionDirectory(sessionID: string): Promise<string | undefined>
  /** Moves a session to another directory (cleanup's move-session step). */
  sessionMove(sessionID: string, directory: string): Promise<void>
  /** Refreshes a project's worktree registry after a removal. */
  worktreeRefresh(projectID: string): Promise<void>
}

/**
 * Unwraps the RPC success envelope (`RpcOutput` is `{output}` on the wire;
 * `Server.RpcAsync` returns the raw body as `json`). A body without an
 * `output` key passes through untouched.
 */
export const rpcOutput = (json: unknown): unknown =>
  json !== null && typeof json === "object" && "output" in json
    ? (json as { output?: unknown }).output
    : json

/**
 * Directory out of a `GET /api/session/:id` body: the protocol wraps the
 * session as `{data: PublicSessionInfo}` (the generated client unwraps it,
 * raw HTTP does not). Tolerates the bare shape too.
 */
export const sessionDirectoryOf = (json: unknown): string | undefined => {
  if (json === null || typeof json !== "object") return undefined
  const body = json as { data?: { location?: { directory?: unknown } }; location?: { directory?: unknown } }
  const directory = body.data?.location?.directory ?? body.location?.directory
  return typeof directory === "string" ? directory : undefined
}

export const createClient = (server: ServerService): MuninnClient => {
  const query = (params: ReadonlyArray<readonly [string, string | number | undefined]>): string => {
    const parts = params
      .filter((entry): entry is readonly [string, string | number] => entry[1] !== undefined)
      .map(([key, value]) => `${key}=${server.EncodeUri(String(value))}`)
    return parts.length > 0 ? `?${parts.join("&")}` : ""
  }

  const get = async <T>(path: string): Promise<T> => {
    const res = await server.RequestAsync("GET", path)
    if (!res.ok) throw new Error(res.error ?? `GET ${path} failed (${res.status})`)
    return res.json as T
  }

  const post = async (path: string, body: unknown): Promise<void> => {
    const res = await server.RequestAsync("POST", path, body)
    if (!res.ok) throw new Error(res.error ?? `POST ${path} failed (${res.status})`)
  }

  return {
    rpc: async <T>(method: string, input?: unknown): Promise<T> => {
      const res = await server.RpcAsync("muninn", method, input)
      if (!res.ok) throw new Error(res.error ?? `Muninn RPC ${method} failed (${res.status})`)
      return rpcOutput(res.json) as T
    },
    projectList: () => get<ListedProject[]>("/api/project"),
    sessionPage: async (projectID, cursor) => {
      const page = await get<SessionPage>(
        `/api/session${query([
          ["project", projectID],
          ["limit", 100],
          ["cursor", cursor],
        ])}`,
      )
      return {
        data: page.data.map((row) => ({
          id: row.id,
          directory: row.location?.directory ?? "",
          parentID: row.parentID,
          outcome: row.outcome,
          time: { busy: row.time?.busy, idle: row.time?.idle, archived: row.time?.archived },
        })),
        next: page.cursor?.next ?? undefined,
      }
    },
    worktreeList: async (projectID) => {
      const trees = await get<Array<{ directory: string }>>(`/api/worktree${query([["projectID", projectID]])}`)
      return trees.map((tree) => tree.directory)
    },
    vcsBranch: async (directory) => {
      // Nested location query, encoded as the generated client encodes it.
      const vcs = await get<{ data?: { branch?: { current?: string } } }>(
        `/api/vcs?location[directory]=${server.EncodeUri(directory)}`,
      )
      return vcs.data?.branch?.current ?? ""
    },
    sessionMessages: async (sessionID) => {
      const all: unknown[] = []
      const seen = new Set<string>()
      let cursor: string | undefined
      // Ascending pages until the cursor runs out; a repeated cursor is a
      // server bug, not a reason to loop (or to throw away what we have).
      // The cursor encodes its own direction: sending `order` alongside it
      // is rejected ("Cursor cannot be combined with order"), so only the
      // first page names the order.
      for (let page = 0; page < 200; page++) {
        const result = await get<MessagePage>(
          `/api/session/${server.EncodeUri(sessionID)}/message${query([
            ["limit", 200],
            ["order", cursor === undefined ? "asc" : undefined],
            ["cursor", cursor],
          ])}`,
        )
        all.push(...result.data)
        const next = result.cursor?.next ?? undefined
        if (!next || seen.has(next)) break
        seen.add(next)
        cursor = next
      }
      return all
    },
    decisionProviderIDs: async () => {
      const out = await get<{ data: Array<{ providerID: string }> }>(`/api/model${query([["types", "decision"]])}`)
      return [...new Set(out.data.map((model) => model.providerID))]
    },
    sessionDirectory: async (sessionID) => {
      const body = await get<unknown>(`/api/session/${server.EncodeUri(sessionID)}`)
      return sessionDirectoryOf(body)
    },
    sessionMove: (sessionID, directory) =>
      post(`/api/session/${server.EncodeUri(sessionID)}/move`, { directory }),
    worktreeRefresh: (projectID) => post("/api/worktree/refresh", { projectID }),
  }
}
