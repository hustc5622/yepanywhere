/**
 * Google AI Ultra plan inside official Pi (`pi auth login google-ai-ultra`).
 *
 * The OAuth client belongs to Pi. Yep launches that CLI and never reads
 * `auth.json` or the refresh token.
 */

export const PI_GOOGLE_AI_ULTRA_PROVIDER_ID = "google-ai-ultra";

/** Yep-facing model ids are `google-ai-ultra/<pi model id>`. */
export const PI_GOOGLE_AI_ULTRA_MODEL_PREFIX = "google-ai-ultra/";

/** Pi's own default model for this plan. */
export const PI_GOOGLE_AI_ULTRA_DEFAULT_MODEL_ID =
  "google-ai-ultra/gemini-4-hydrogen";

/**
 * Selected in the Pi credential picker. It is not a gateway API key and must
 * not be sent as `llmGatewayKeyId`.
 */
export const PI_GOOGLE_AI_ULTRA_CREDENTIAL_ID = "subscription:google-ai-ultra";

export function isPiGoogleAiUltraModelId(
  modelId: string | null | undefined,
): boolean {
  return (
    typeof modelId === "string" &&
    modelId.startsWith(PI_GOOGLE_AI_ULTRA_MODEL_PREFIX)
  );
}

export function piGoogleAiUltraBareModelId(modelId: string): string {
  return isPiGoogleAiUltraModelId(modelId)
    ? modelId.slice(PI_GOOGLE_AI_ULTRA_MODEL_PREFIX.length)
    : modelId;
}

export type PiGoogleUltraLoginStatus =
  | "pending"
  | "submitting"
  | "completed"
  | "failed"
  | "canceled";

export interface PiGoogleUltraLoginState {
  status: PiGoogleUltraLoginStatus;
  /** Google OAuth URL printed by `pi auth login google-ai-ultra`. */
  authUrl: string | null;
  error: string | null;
  startedAt: string;
}

export interface PiGoogleUltraAccountResponse {
  installed: boolean;
  authenticated: boolean;
  /** Absolute path of the pi binary Yep uses, when installed. */
  piPath: string | null;
  login: PiGoogleUltraLoginState | null;
}
