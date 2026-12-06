import type { LiveProviderName, ProviderName } from "@yep-anywhere/shared";
import { resolveModelDisplayLabel } from "@yep-anywhere/shared";
import { useOptionalI18n } from "../i18n";
import { parseCursorModelBadge } from "../lib/cursorModels";

const PROVIDER_COLORS: Record<LiveProviderName, string> = {
  claude: "var(--provider-claude)", // Claude orange
  "claude-ollama": "var(--provider-claude)", // Same as Claude (uses Claude SDK)
  codex: "var(--provider-codex)", // OpenAI green
  "codex-oss": "var(--provider-codex)", // OpenAI green (same as codex)
  gemini: "var(--provider-gemini)", // Google blue
  "gemini-acp": "var(--provider-gemini)", // Google blue (same as gemini)
  pi: "var(--provider-pi)", // Pi cyan
  cursor: "var(--provider-cursor)",
  mcode: "var(--provider-mcode)",
  agy: "var(--provider-agy)",
  dsh: "var(--provider-dsh)",
};

/**
 * Provider 主题色（CSS 变量表达式）。未知或已退役 provider 返回 undefined，
 * 由调用方回落到默认品牌色。
 */
export function getProviderAccentColor(
  provider: ProviderName | null | undefined,
): string | undefined {
  if (!provider) return undefined;
  return PROVIDER_COLORS[provider as LiveProviderName];
}

const PROVIDER_LABELS: Record<LiveProviderName, string> = {
  claude: "Claude",
  // Same product brand as `claude` (both use the Claude SDK + Anthropic agent
  // loop). The model name is what distinguishes them — e.g. "Sonnet 4" vs a
  // local "MiniMax-M3" — so we deliberately don't surface "Ollama" as the
  // short label here; the model chip carries that information instead.
  "claude-ollama": "Claude",
  codex: "Codex",
  "codex-oss": "CodexOSS",
  gemini: "Gemini",
  "gemini-acp": "Gemini ACP",
  pi: "Pi",
  cursor: "Cursor",
  mcode: "MiniMax",
  agy: "Antigravity",
  dsh: "dsh",
};

/** Short product label for a provider (e.g. "Cursor"); undefined when unknown. */
export function getProviderLabel(
  provider: ProviderName | null | undefined,
): string | undefined {
  if (!provider) return undefined;
  return PROVIDER_LABELS[provider as LiveProviderName];
}

interface ProviderBadgeProps {
  provider: ProviderName;
  /** Show as small dot only (for sidebar) vs full badge (for header) */
  compact?: boolean;
  /** Model name to display alongside provider (e.g., "opus", "sonnet") */
  model?: string;
  /** Provider-specific reasoning effort (e.g., Codex "xhigh", Claude "max") */
  reasoningEffort?: string;
  /** Provider-specific service tier / speed label (e.g., "fast") */
  serviceTier?: string;
  /** Whether the session is actively thinking/processing */
  isThinking?: boolean;
  className?: string;
}

/**
 * Badge showing which AI provider is running a session.
 * Use compact mode for sidebar lists, full mode for session headers.
 */
export function ProviderBadge({
  provider,
  compact = false,
  model,
  reasoningEffort,
  serviceTier,
  isThinking = false,
  className = "",
}: ProviderBadgeProps) {
  const i18n = useOptionalI18n();
  const color = PROVIDER_COLORS[provider as LiveProviderName] ?? "currentColor";
  const label = PROVIDER_LABELS[provider as LiveProviderName] ?? provider;

  // Format model name for display
  const getModelLabel = (modelName: string | undefined): string | null => {
    if (!modelName) return null;
    if (modelName === "default") return null;
    return resolveModelDisplayLabel(modelName);
  };

  const normalizeConfigLabel = (value: string | undefined): string | null => {
    const trimmed = value?.trim();
    return trimmed ? trimmed : null;
  };

  const getReasoningEffortLabel = (
    effort: string | undefined,
  ): string | null => {
    const normalized = normalizeConfigLabel(effort);
    if (
      !normalized ||
      normalized === "none" ||
      (provider === "pi" && normalized === "default")
    ) {
      return null;
    }
    return normalized;
  };

  const getServiceTierLabel = (): string | null => {
    const normalized = normalizeConfigLabel(serviceTier);
    if (provider === "codex" || provider === "codex-oss") {
      if (normalized === "priority" || normalized === "fast") {
        return i18n?.t("codexFastModeLabel") ?? "Fast (priority)";
      }
      if (normalized === "default") {
        return i18n?.t("codexStandardModeLabel") ?? "Standard";
      }
    }
    return normalized;
  };

  const labelOr = (
    key: Parameters<NonNullable<typeof i18n>["t"]>[0],
    fallback: string,
  ) => i18n?.t(key) ?? fallback;

  const getCursorThinkingLabel = (value: string | undefined): string | null => {
    if (value === "true")
      return labelOr("cursorModelThinkingOn", "Thinking: on");
    if (value === "false")
      return labelOr("newSessionThinkingOff", "Thinking: off");
    return normalizeConfigLabel(value);
  };

  const getCursorReasoningLabel = (
    value: string | undefined,
  ): string | null => {
    switch (value) {
      case undefined:
      case "":
        return null;
      case "none":
        return labelOr("newSessionThinkingOff", "Thinking: off");
      case "minimal":
        return labelOr("cursorModelEffortMinimal", "Minimal");
      case "low":
        return labelOr("newSessionEffortLow", "Low");
      case "medium":
        return labelOr("newSessionEffortMedium", "Medium");
      case "high":
        return labelOr("newSessionEffortHigh", "High");
      case "xhigh":
      case "extra-high":
        return labelOr("newSessionEffortXHigh", "Extra high");
      case "max":
        return labelOr("newSessionEffortMax", "Max");
      default:
        return value;
    }
  };

  const getCursorFastLabel = (value: string | undefined): string | null => {
    if (value === "true") return labelOr("cursorModelFastOn", "Fast");
    if (value === "false") return labelOr("cursorModelFastOff", "Fast off");
    return normalizeConfigLabel(value);
  };

  const cursorBadge =
    provider === "cursor" ? parseCursorModelBadge(model) : null;
  const cursorReasoningCovered = Boolean(
    cursorBadge?.reasoning || cursorBadge?.thinking,
  );

  const modelLabel = getModelLabel(cursorBadge?.modelId ?? model);
  const configLabel = [
    modelLabel,
    cursorBadge?.context,
    getCursorThinkingLabel(cursorBadge?.thinking),
    getCursorReasoningLabel(cursorBadge?.reasoning),
    cursorReasoningCovered ? null : getReasoningEffortLabel(reasoningEffort),
    getServiceTierLabel(),
    getCursorFastLabel(cursorBadge?.fast),
  ]
    .filter((value): value is string => Boolean(value))
    .join(" · ");

  if (compact) {
    return (
      <span
        className={`provider-badge-stripe ${className}`}
        style={{ backgroundColor: color }}
        title={configLabel ? `${label} (${configLabel})` : label}
        aria-label={`Provider: ${label}${configLabel ? ` (${configLabel})` : ""}`}
      />
    );
  }

  // When thinking, dot is always orange with pulse animation
  const dotClass = isThinking
    ? "provider-badge-dot-inline thinking"
    : "provider-badge-dot-inline";
  const dotStyle = isThinking
    ? { backgroundColor: "var(--thinking-color)" }
    : { backgroundColor: color };

  return (
    <span
      className={`provider-badge${configLabel ? " provider-badge--mobile-config-only" : ""} ${className}`}
      style={{ borderColor: color, color }}
      title={configLabel ? `${label} · ${configLabel}` : label}
    >
      <span className={dotClass} style={dotStyle} />
      <span className="provider-badge-label">{label}</span>
      {configLabel && (
        <span className="provider-badge-model">{configLabel}</span>
      )}
    </span>
  );
}
