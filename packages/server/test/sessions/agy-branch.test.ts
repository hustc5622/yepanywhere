import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { UrlProjectId } from "@yep-anywhere/shared";
import { afterEach, describe, expect, it } from "vitest";
import {
  type AgyForkLineage,
  AgySessionReader,
} from "../../src/sessions/agy-reader.js";
import {
  agyStepEntryId,
  parseAgyStepEntryId,
} from "../../src/sessions/agy-store.js";
import { normalizeSession } from "../../src/sessions/normalization.js";

function openSqlite() {
  const sqlite = process.getBuiltinModule?.("node:sqlite") as
    | {
        DatabaseSync: new (
          path: string,
        ) => {
          exec(sql: string): void;
          prepare(sql: string): { run(...params: unknown[]): unknown };
          close(): void;
        };
      }
    | undefined;
  if (!sqlite) throw new Error("node:sqlite unavailable");
  return sqlite;
}

const SOURCE = "a0476472-2b9a-4ba8-807f-fa5b2b5adfac";
const FORK = "22711671-a480-44c1-b939-3b242a355855";
const FRESH = "33333333-4444-4555-8666-777777777777";

type Step = Record<string, unknown>;

const user = (index: number, at: string, text: string): Step => ({
  step_index: index,
  source: "USER_EXPLICIT",
  type: "USER_INPUT",
  status: "DONE",
  created_at: at,
  content: `<USER_REQUEST>\n${text}\n</USER_REQUEST>`,
});
const reply = (index: number, at: string, text: string): Step => ({
  step_index: index,
  source: "MODEL",
  type: "PLANNER_RESPONSE",
  status: "DONE",
  created_at: at,
  content: text,
});

const SOURCE_STEPS = [
  user(0, "2026-11-21T08:00:00Z", "first"),
  reply(1, "2026-11-21T08:00:05Z", "a1"),
  user(2, "2026-11-21T08:01:00Z", "second"),
  reply(3, "2026-11-21T08:01:05Z", "a2"),
  user(4, "2026-11-21T08:02:00Z", "third"),
  reply(5, "2026-11-21T08:02:05Z", "a3"),
];
// agy ForkConversation at step 1: steps 0..1 keep their indexes and
// timestamps, then the fork notice and the edited prompt follow. Its later
// prompts reuse step indexes the source also has.
const FORK_STEPS = [
  SOURCE_STEPS[0] as Step,
  SOURCE_STEPS[1] as Step,
  {
    step_index: 2,
    source: "SYSTEM",
    type: "SYSTEM_MESSAGE",
    status: "DONE",
    created_at: "2026-11-21T09:00:00Z",
    content: "<SYSTEM_MESSAGE>forked</SYSTEM_MESSAGE>",
  },
  user(3, "2026-11-21T09:00:01Z", "second, edited"),
  reply(4, "2026-11-21T09:00:05Z", "b2"),
  user(5, "2026-11-21T09:01:00Z", "follow-up"),
  reply(6, "2026-11-21T09:01:05Z", "b3"),
];
// Editing the first prompt starts a fresh conversation; resubmitting the
// same text must not count as copied history.
const FRESH_STEPS = [
  user(0, "2026-11-21T10:00:00Z", "first"),
  reply(1, "2026-11-21T10:00:05Z", "c1"),
];

const LINEAGE: AgyForkLineage[] = [
  {
    sessionId: FORK,
    forkParentSessionId: SOURCE,
    forkTargetMessageId: agyStepEntryId(SOURCE, 2),
  },
  {
    sessionId: FRESH,
    forkParentSessionId: SOURCE,
    forkTargetMessageId: agyStepEntryId(SOURCE, 0),
  },
];

describe("agy edit-fork branch view", () => {
  let dataDir: string;
  afterEach(async () => {
    if (dataDir) await rm(dataDir, { recursive: true, force: true });
  });

  async function seed(): Promise<void> {
    dataDir = await mkdtemp(join(tmpdir(), "agy-branch-"));
    await mkdir(join(dataDir, "conversations"), { recursive: true });
    const { DatabaseSync } = openSqlite();
    const catalog = new DatabaseSync(
      join(dataDir, "conversation_summaries.db"),
    );
    catalog.exec(`CREATE TABLE conversation_summaries (
      conversation_id text PRIMARY KEY, title text NOT NULL DEFAULT '',
      preview text NOT NULL DEFAULT '', step_count integer NOT NULL DEFAULT 0,
      last_modified_time datetime NOT NULL, workspace_uris text NOT NULL,
      status text NOT NULL DEFAULT '', parent_conversation_id text NOT NULL DEFAULT '',
      last_user_input_time datetime NOT NULL)`);
    const insert = catalog.prepare(
      "INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
    );
    for (const [id, steps, at] of [
      [SOURCE, SOURCE_STEPS, "2026-11-21 08:02:05+00:00"],
      [FORK, FORK_STEPS, "2026-11-21 09:01:05+00:00"],
      [FRESH, FRESH_STEPS, "2026-11-21 10:00:05+00:00"],
    ] as const) {
      const logs = join(dataDir, "brain", id, ".system_generated", "logs");
      await mkdir(logs, { recursive: true });
      await writeFile(
        join(logs, "transcript_full.jsonl"),
        `${steps.map((step) => JSON.stringify(step)).join("\n")}\n`,
      );
      insert.run(
        id,
        "Pong",
        "Pong",
        steps.length,
        at,
        JSON.stringify(["file:///w"]),
        "CASCADE_RUN_STATUS_IDLE",
        "",
        at,
      );
    }
    catalog.close();
  }

  const reader = (lineage: AgyForkLineage[] = LINEAGE) =>
    new AgySessionReader({
      dataDir,
      projectPath: "/w",
      getForkLineage: () => lineage,
    });

  it("qualifies step ids by conversation", () => {
    expect(agyStepEntryId(SOURCE, 8)).toBe(`agy-${SOURCE}-step-8`);
    expect(parseAgyStepEntryId(agyStepEntryId(SOURCE, 8))).toEqual({
      sessionId: SOURCE,
      stepIndex: 8,
    });
    expect(parseAgyStepEntryId("agy-step-3")).toEqual({
      sessionId: null,
      stepIndex: 3,
    });
    expect(parseAgyStepEntryId("agy-call-1-0")).toBeNull();
    expect(parseAgyStepEntryId("msg_user")).toBeNull();
  });

  it("shows the edited prompts as siblings of the prompts they replaced", async () => {
    await seed();
    const state = await reader().getBranchState(FORK);
    if (!state) throw new Error("branch state expected");
    const byId = new Map(state.branches.map((branch) => [branch.id, branch]));
    const id = agyStepEntryId;

    // Copied history is not a branch of its own.
    expect(byId.has(id(FORK, 0))).toBe(false);
    expect(state.branches.map((branch) => branch.id).sort()).toEqual(
      [
        id(SOURCE, 0),
        id(SOURCE, 2),
        id(SOURCE, 4),
        id(FORK, 3),
        id(FORK, 5),
        id(FRESH, 0),
      ].sort(),
    );
    expect(byId.get(id(FORK, 3))).toMatchObject({
      sessionId: FORK,
      parentId: id(SOURCE, 0),
      siblingCount: 2,
      isActive: true,
    });
    expect(byId.get(id(SOURCE, 2))).toMatchObject({
      parentId: id(SOURCE, 0),
      siblingCount: 2,
    });
    expect(byId.get(id(FORK, 5))?.parentId).toBe(id(FORK, 3));
    // The resubmitted first prompt has a new timestamp, so it is an edit.
    expect(byId.get(id(FRESH, 0))).toMatchObject({
      sessionId: FRESH,
      parentId: byId.get(id(SOURCE, 0))?.parentId,
      siblingCount: 2,
    });
    expect(state.activeBranchId).toBe(id(FORK, 5));
  });

  it("annotates the loaded transcript with its branch switcher", async () => {
    await seed();
    const loaded = await reader().getSession(FORK, "p" as UrlProjectId);
    expect(loaded?.branchState?.sessionId).toBe(FORK);
    const users = loaded?.precomputedPiMessages?.messages.filter(
      (message) => message.type === "user",
    );
    expect(users?.map((message) => message.uuid)).toEqual([
      agyStepEntryId(FORK, 0),
      agyStepEntryId(FORK, 3),
      agyStepEntryId(FORK, 5),
    ]);
    if (!loaded) throw new Error("session expected");
    const session = normalizeSession(loaded);
    expect(session.branchState?.sessionId).toBe(FORK);
    const edited = session.messages.find(
      (message) => message.uuid === agyStepEntryId(FORK, 3),
    );
    expect(edited?.branch).toMatchObject({
      sessionId: FORK,
      siblingIndex: 2,
      siblingCount: 2,
    });
    expect(
      edited?.branch?.alternatives.map((branch) => branch.sessionId),
    ).toEqual([SOURCE, FORK]);
  });

  it("has no branch state without recorded lineage", async () => {
    await seed();
    expect(await reader([]).getBranchState(FORK)).toBeUndefined();
    const loaded = await reader([]).getSession(SOURCE, "p" as UrlProjectId);
    expect(loaded?.branchState).toBeUndefined();
  });

  it("restores upload manifest paths rewritten across multi-hop agy forks and preserves branch matching", async () => {
    const projectId = "L3c" as UrlProjectId;
    const FORK2 = "44444444-5555-4666-8777-888888888888";
    const uploadsRoot = await mkdtemp(join(tmpdir(), "agy-uploads-"));
    const uploadsDir = join(uploadsRoot, "uploads");
    try {
      const fileA = "fc15ece8-0b5b-4210-9a03-f002c8b6522a_image.png";
      const fileB = "02da5ea4-e91e-4d49-a036-ed984e99e192_my shot.png";
      const fileInFork2 = "c6563398-2785-4d7d-9b6d-cb112cce3a55_image.png";
      const deletedFile = "99999999-1111-4222-8333-444444444444_gone.png";

      await mkdir(join(uploadsDir, projectId, SOURCE), { recursive: true });
      await mkdir(join(uploadsDir, projectId, FORK2), { recursive: true });
      await writeFile(join(uploadsDir, projectId, SOURCE, fileA), "png-a");
      await writeFile(join(uploadsDir, projectId, SOURCE, fileB), "png-b");
      await writeFile(
        join(uploadsDir, projectId, FORK2, fileInFork2),
        "png-fork2",
      );

      const makePromptWithUploads = (sessionId: string) =>
        [
          "check @[image.png] and @[my shot.png]",
          "",
          "User uploaded files:",
          `- image.png (10.0 KB, image/png): ${uploadsDir}/${projectId}/${sessionId}/${fileA}`,
          `- my shot.png (12.0 KB, image/png): ${uploadsDir}/${projectId}/${sessionId}/${fileB}`,
          `- ref.png (10.0 KB, image/png): /api/projects/${projectId}/sessions/${sessionId}/upload/${encodeURIComponent(fileA)}`,
        ].join("\n");

      const sourceSteps = [
        user(0, "2026-11-30T02:09:22Z", makePromptWithUploads(SOURCE)),
        reply(1, "2026-11-30T02:09:30Z", "a1"),
        user(2, "2026-11-30T02:10:00Z", "second"),
        reply(3, "2026-11-30T02:10:05Z", "a2"),
      ];
      // Simulate agy ForkConversation rewriting SOURCE -> FORK -> FORK2 in text
      const fork1Steps = [
        user(0, "2026-11-30T02:09:22Z", makePromptWithUploads(FORK)),
        reply(1, "2026-11-30T02:09:30Z", "a1"),
        user(3, "2026-11-30T02:40:00Z", "second edited once"),
        reply(4, "2026-11-30T02:40:05Z", "b2"),
      ];
      const fork2Steps = [
        user(0, "2026-11-30T02:09:22Z", makePromptWithUploads(FORK2)),
        reply(1, "2026-11-30T02:09:30Z", "a1"),
        user(
          3,
          "2026-11-30T02:52:00Z",
          [
            "second edited twice @[image.png]",
            "",
            "User uploaded files:",
            `- image.png (8.0 KB, image/png): ${uploadsDir}/${projectId}/${FORK2}/${fileInFork2}`,
            `- gone.png (5.0 KB, image/png): ${uploadsDir}/${projectId}/${FORK2}/${deletedFile}`,
          ].join("\n"),
        ),
        reply(4, "2026-11-30T02:52:05Z", "c2"),
      ];

      dataDir = await mkdtemp(join(tmpdir(), "agy-branch-uploads-"));
      await mkdir(join(dataDir, "conversations"), { recursive: true });
      const { DatabaseSync } = openSqlite();
      const catalog = new DatabaseSync(
        join(dataDir, "conversation_summaries.db"),
      );
      catalog.exec(`CREATE TABLE conversation_summaries (
        conversation_id text PRIMARY KEY, title text NOT NULL DEFAULT '',
        preview text NOT NULL DEFAULT '', step_count integer NOT NULL DEFAULT 0,
        last_modified_time datetime NOT NULL, workspace_uris text NOT NULL,
        status text NOT NULL DEFAULT '', parent_conversation_id text NOT NULL DEFAULT '',
        last_user_input_time datetime NOT NULL)`);
      const insert = catalog.prepare(
        "INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
      );
      for (const [id, steps, at] of [
        [SOURCE, sourceSteps, "2026-11-30 02:10:05+00:00"],
        [FORK, fork1Steps, "2026-11-30 02:40:05+00:00"],
        [FORK2, fork2Steps, "2026-11-30 02:52:05+00:00"],
      ] as const) {
        const logs = join(dataDir, "brain", id, ".system_generated", "logs");
        await mkdir(logs, { recursive: true });
        await writeFile(
          join(logs, "transcript_full.jsonl"),
          `${steps.map((step) => JSON.stringify(step)).join("\n")}\n`,
        );
        insert.run(
          id,
          "Resume",
          "Resume",
          steps.length,
          at,
          JSON.stringify(["file:///w"]),
          "CASCADE_RUN_STATUS_IDLE",
          "",
          at,
        );
      }
      catalog.close();

      const forkLineage: AgyForkLineage[] = [
        {
          sessionId: FORK,
          forkParentSessionId: SOURCE,
          forkTargetMessageId: agyStepEntryId(SOURCE, 2),
        },
        {
          sessionId: FORK2,
          forkParentSessionId: FORK,
          forkTargetMessageId: agyStepEntryId(FORK, 3),
        },
      ];

      const agyReader = new AgySessionReader({
        dataDir,
        uploadsDir,
        projectPath: "/w",
        getForkLineage: () => forkLineage,
      });

      const loaded = await agyReader.getSession(FORK2, projectId);
      if (!loaded) throw new Error("session expected");
      const userMessages = loaded.precomputedPiMessages?.messages.filter(
        (message) => message.type === "user",
      );
      const firstText = (
        userMessages?.[0]?.message?.content as Array<{ text?: string }>
      )?.[0]?.text;
      const secondText = (
        userMessages?.[1]?.message?.content as Array<{ text?: string }>
      )?.[0]?.text;

      // Ancestor uploads are restored to SOURCE.
      expect(firstText).toContain(
        `${uploadsDir}/${projectId}/${SOURCE}/${fileA}`,
      );
      expect(firstText).toContain(
        `${uploadsDir}/${projectId}/${SOURCE}/${fileB}`,
      );
      expect(firstText).toContain(
        `/api/projects/${projectId}/sessions/${SOURCE}/upload/${encodeURIComponent(fileA)}`,
      );
      // Files uploaded directly on FORK2 stay under FORK2; deleted file stays untouched.
      expect(secondText).toContain(
        `${uploadsDir}/${projectId}/${FORK2}/${fileInFork2}`,
      );
      expect(secondText).toContain(
        `${uploadsDir}/${projectId}/${FORK2}/${deletedFile}`,
      );

      // Because step 0 text now matches across SOURCE/FORK/FORK2, copied step 0
      // is collapsed into the canonical SOURCE root instead of diverging.
      const branchIds = loaded.branchState?.branches.map((branch) => branch.id);
      expect(branchIds).toContain(agyStepEntryId(SOURCE, 0));
      expect(branchIds).not.toContain(agyStepEntryId(FORK, 0));
      expect(branchIds).not.toContain(agyStepEntryId(FORK2, 0));

      // Even without recorded fork lineage (e.g. forked directly in agy CLI),
      // sibling-session fallback within the same project still recovers files.
      const unlinkedReader = new AgySessionReader({
        dataDir,
        uploadsDir,
        projectPath: "/w",
        getForkLineage: () => [],
      });
      const unlinkedLoaded = await unlinkedReader.getSession(FORK2, projectId);
      const unlinkedFirstText = (
        unlinkedLoaded?.precomputedPiMessages?.messages.find(
          (message) => message.type === "user",
        )?.message?.content as Array<{ text?: string }>
      )?.[0]?.text;
      expect(unlinkedFirstText).toContain(
        `${uploadsDir}/${projectId}/${SOURCE}/${fileA}`,
      );
      expect(unlinkedFirstText).toContain(
        `${uploadsDir}/${projectId}/${SOURCE}/${fileB}`,
      );
    } finally {
      await rm(uploadsRoot, { recursive: true, force: true });
    }
  });
});
