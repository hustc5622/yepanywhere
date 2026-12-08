import type {
  BackgroundWorkItem,
  BackgroundWorkKind,
} from "@yep-anywhere/shared";
import type { useI18n } from "../i18n";

type Translator = ReturnType<typeof useI18n>["t"];

export function backgroundWorkKindLabel(
  kind: BackgroundWorkKind,
  t: Translator,
): string {
  switch (kind) {
    case "command":
      return t("backgroundWorkKindCommand");
    case "workflow":
      return t("backgroundWorkKindWorkflow");
    case "schedule":
      return t("backgroundWorkKindSchedule");
    case "subagent":
      return t("backgroundWorkKindSubagent");
    case "swarm":
      return t("backgroundWorkKindSwarm");
    case "side_conversation":
      return t("backgroundWorkKindSideConversation");
    case "tool":
      return t("backgroundWorkKindTool");
  }
}

export function backgroundWorkItemTitle(
  item: BackgroundWorkItem,
  t: Translator,
): string {
  if (item.id === "swarm:board-wake") {
    return t("backgroundWorkSwarmBoardWake");
  }
  if (item.kind === "side_conversation") {
    if (item.label === "Side conversation") {
      return item.status === "running"
        ? t("backgroundWorkSideRunning")
        : t("backgroundWorkSideIdle");
    }
    return item.label;
  }
  return item.label;
}

export function formatShortDuration(ms: number): string {
  const totalSeconds = Math.max(0, Math.floor(ms / 1000));
  if (totalSeconds < 60) return `${totalSeconds}s`;
  const totalMinutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  if (totalMinutes < 60) {
    return seconds > 0 && totalMinutes < 5
      ? `${totalMinutes}m ${seconds}s`
      : `${totalMinutes}m`;
  }
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  return minutes > 0 ? `${hours}h ${minutes}m` : `${hours}h`;
}

export function formatBackgroundWorkTiming(
  item: BackgroundWorkItem,
  nowMs: number,
  t: Translator,
): string | null {
  if (item.nextRunAt) {
    const nextMs = Date.parse(item.nextRunAt);
    if (Number.isFinite(nextMs)) {
      const remainingMs = nextMs - nowMs;
      if (remainingMs <= 15_000) return t("backgroundWorkDueSoon");
      return t("backgroundWorkNextRun", {
        remaining: formatShortDuration(remainingMs),
      });
    }
  }
  if (item.startedAt) {
    const startMs = Date.parse(item.startedAt);
    if (Number.isFinite(startMs)) {
      const elapsedMs = Math.max(0, nowMs - startMs);
      if (elapsedMs < 15_000) return t("backgroundWorkStartedRecently");
      return t("backgroundWorkElapsed", {
        elapsed: formatShortDuration(elapsedMs),
      });
    }
  }
  if (item.lastActivityAt) {
    const lastMs = Date.parse(item.lastActivityAt);
    if (Number.isFinite(lastMs)) {
      return t("backgroundWorkLastActivity", {
        elapsed: formatShortDuration(nowMs - lastMs),
      });
    }
  }
  return null;
}

const TOOLTIP_MAX_ITEMS = 3;

export function formatBackgroundWorkTooltip(
  items: readonly BackgroundWorkItem[],
  t: Translator,
): string {
  const lines = items.slice(0, TOOLTIP_MAX_ITEMS).map((item) => {
    const kind = backgroundWorkKindLabel(item.kind, t);
    const title = backgroundWorkItemTitle(item, t);
    return `[${kind}] ${title}`;
  });
  if (items.length > TOOLTIP_MAX_ITEMS) {
    lines.push(
      t("backgroundWorkMore", { count: items.length - TOOLTIP_MAX_ITEMS }),
    );
  }
  return lines.join("\n");
}
