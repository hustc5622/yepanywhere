import { useI18n } from "../i18n";
import type { ProviderName } from "../types";
import { PinIcon } from "./PinIcon";
import { getProviderLabel } from "./ProviderBadge";

interface ProviderPinBadgeProps {
  provider?: ProviderName;
  className?: string;
}

/**
 * Marks a session pinned inside the provider's own app (currently Cursor App).
 * Deliberately styled apart from Yep's green pin: Yep only reads this state,
 * and toggling Yep's pin never changes it.
 */
export function ProviderPinBadge({
  provider,
  className,
}: ProviderPinBadgeProps) {
  const { t } = useI18n();
  const name = getProviderLabel(provider) ?? provider ?? "";
  const title = t("sessionProviderPinnedTitle", { provider: name });
  return (
    <span
      className={["session-provider-pin-badge", className]
        .filter(Boolean)
        .join(" ")}
      role="img"
      aria-label={title}
      title={title}
    >
      <PinIcon size={10} />
      <span className="session-provider-pin-badge__label">{name}</span>
    </span>
  );
}
