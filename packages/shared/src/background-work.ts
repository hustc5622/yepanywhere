import { z } from "zod";

export const BackgroundWorkKindSchema = z.enum([
  "command",
  "workflow",
  "schedule",
  "subagent",
  "swarm",
  "side_conversation",
  "tool",
]);

export type BackgroundWorkKind = z.infer<typeof BackgroundWorkKindSchema>;

export const BackgroundWorkTargetSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("side_conversation") }).strict(),
  z
    .object({
      type: z.literal("swarm"),
      tab: z.enum(["workers", "board"]).optional(),
      agentId: z.string().min(1).optional(),
    })
    .strict(),
  z
    .object({
      type: z.literal("subagent"),
      agentId: z.string().min(1),
    })
    .strict(),
]);

export type BackgroundWorkTarget = z.infer<typeof BackgroundWorkTargetSchema>;

export const BackgroundWorkItemSchema = z
  .object({
    id: z.string().min(1),
    kind: BackgroundWorkKindSchema,
    /** Short human-readable title (command summary, role, schedule prompt, etc.). */
    label: z.string().min(1),
    /** Optional secondary detail (full command, cron expression, worker activity, task id). */
    detail: z.string().min(1).optional(),
    /** Optional finer state for items with active vs keepalive phases (e.g. side conversation). */
    status: z.enum(["running", "idle"]).optional(),
    /** ISO timestamp when this background item started. */
    startedAt: z.string().min(1).optional(),
    /** Most recent observed activity when the start time is unknown. */
    lastActivityAt: z.string().min(1).optional(),
    /** ISO timestamp when a one-shot timer is expected to fire. */
    nextRunAt: z.string().min(1).optional(),
    /** True for recurring cron schedules or daemon commands. */
    recurring: z.boolean().optional(),
    /** True when completion/trigger will automatically wake the main session. */
    wakesSession: z.boolean().optional(),
    /** Optional UI action target (open side conversation, swarm board, or subagent detail). */
    target: BackgroundWorkTargetSchema.optional(),
  })
  .strict();

export type BackgroundWorkItem = z.infer<typeof BackgroundWorkItemSchema>;

/** True when all reported background items are side conversations (no background tasks). */
export function isSideConversationOnlyBackgroundWork(
  items?: readonly BackgroundWorkItem[] | null,
): boolean {
  return (
    Array.isArray(items) &&
    items.length > 0 &&
    items.every((item) => item.kind === "side_conversation")
  );
}

/** Stable comparison signature for cache stamps and change detection. */
export function backgroundWorkSignature(
  items?: readonly BackgroundWorkItem[] | null,
): string {
  if (!items || items.length === 0) return "";
  return JSON.stringify(
    items.map((item) => [
      item.id,
      item.kind,
      item.label,
      item.detail ?? "",
      item.status ?? "",
      item.startedAt ?? "",
      item.lastActivityAt ?? "",
      item.nextRunAt ?? "",
      item.recurring === true,
      item.wakesSession === true,
      item.target ?? null,
    ]),
  );
}
