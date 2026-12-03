import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { Hono } from "hono";
import { stream } from "hono/streaming";

const execFileAsync = promisify(execFile);

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const MAX_LOG_BYTES = 96 * 1024;
const MAX_JOBS = 20;
const JOB_START_GRACE_MS = 30_000;
let deploymentStartInFlight = false;

export type DeploymentActionId =
  | "full"
  | "server"
  | "server-dev"
  | "server-restart"
  | "services-restart"
  | "server-build"
  | "apk"
  | "apk-build"
  | "apk-install-existing";

export type DeploymentJobStatus = "running" | "succeeded" | "failed";

export interface DeploymentAction {
  id: DeploymentActionId;
  args: string[];
  requiresDevice: boolean;
  supportsBuildType: boolean;
  supportsInstall: boolean;
  supportsSkipChecks: boolean;
  supportsRestartTargets?: boolean;
}

export interface AdbDevice {
  id: string;
  state: string;
  model?: string;
  product?: string;
}

export type ApkBuildType = "release" | "debug";

export interface DeploymentApkInfo {
  buildType: ApkBuildType;
  fileName: string;
  size: number;
  mtimeMs: number;
  builtAt: string;
  downloadPath: string;
}

export interface DeploymentJob {
  id: string;
  action: DeploymentActionId;
  args: string[];
  command: string;
  status: DeploymentJobStatus;
  startedAt: string;
  updatedAt: string;
  finishedAt?: string;
  pid?: number;
  exitCode?: number | null;
  signal?: string | null;
  log?: string;
}

interface DeploymentJobRecord extends Omit<DeploymentJob, "log"> {
  logPath: string;
  resultPath?: string;
}

interface DeploymentJobResult {
  finishedAt: string;
  exitCode: number | null;
  signal: string | null;
  error?: string;
}

export interface DeploymentStatusResponse {
  available: boolean;
  reason?: string;
  repoRoot?: string;
  scriptPath?: string;
  packageVersion?: string | null;
  stagedBuild?: {
    version: string;
    buildId: string;
    builtAt: string;
  } | null;
  actions: DeploymentAction[];
  adb: {
    available: boolean;
    devices: AdbDevice[];
    error?: string;
  };
  apk: {
    latest: DeploymentApkInfo | null;
    artifacts: DeploymentApkInfo[];
  };
  currentJob: DeploymentJob | null;
}

export interface StartDeploymentRequest {
  action?: DeploymentActionId;
  buildType?: "debug" | "release";
  install?: boolean;
  deviceId?: string;
  skipChecks?: boolean;
  allowSessionInterrupt?: boolean;
  restartTargets?: DeploymentRestartTargets;
}

export interface DeploymentRestartTargets {
  server?: boolean;
  codexBridge?: boolean;
  runtime?: boolean;
}

export interface DeployRoutesOptions {
  dataDir?: string;
  repoRoot?: string;
}

const DEPLOYMENT_ACTIONS: DeploymentAction[] = [
  {
    id: "server",
    args: ["--server-only"],
    requiresDevice: false,
    supportsBuildType: false,
    supportsInstall: false,
    supportsSkipChecks: true,
    supportsRestartTargets: true,
  },
  {
    id: "server-dev",
    args: ["--dev-server"],
    requiresDevice: false,
    supportsBuildType: false,
    supportsInstall: false,
    supportsSkipChecks: false,
  },
  {
    id: "server-restart",
    args: ["--server-only", "--restart-only"],
    requiresDevice: false,
    supportsBuildType: false,
    supportsInstall: false,
    supportsSkipChecks: false,
    supportsRestartTargets: true,
  },
  {
    id: "services-restart",
    args: [],
    requiresDevice: false,
    supportsBuildType: false,
    supportsInstall: false,
    supportsSkipChecks: false,
    supportsRestartTargets: true,
  },
  {
    id: "server-build",
    args: ["--server-only", "--server-build-only"],
    requiresDevice: false,
    supportsBuildType: false,
    supportsInstall: false,
    supportsSkipChecks: true,
  },
  {
    id: "apk",
    args: ["--apk-only"],
    requiresDevice: false,
    supportsBuildType: true,
    supportsInstall: true,
    supportsSkipChecks: false,
  },
  {
    id: "apk-build",
    args: ["--apk-only", "--no-install"],
    requiresDevice: false,
    supportsBuildType: true,
    supportsInstall: false,
    supportsSkipChecks: false,
  },
  {
    id: "apk-install-existing",
    args: ["--apk-only", "--no-build"],
    requiresDevice: false,
    supportsBuildType: true,
    supportsInstall: false,
    supportsSkipChecks: false,
  },
  {
    id: "full",
    args: [],
    requiresDevice: false,
    supportsBuildType: true,
    supportsInstall: true,
    supportsSkipChecks: true,
    supportsRestartTargets: true,
  },
];

function uniq(values: string[]): string[] {
  return [...new Set(values.filter(Boolean))];
}

function defaultDataDir(): string {
  return (
    process.env.YEP_ANYWHERE_DATA_DIR ||
    path.join(os.homedir(), ".yep-anywhere")
  );
}

function getCandidateRepoRoots(explicit?: string): string[] {
  return uniq([
    explicit ?? "",
    process.env.YEP_DEPLOY_REPO_ROOT ?? "",
    process.cwd(),
    path.resolve(__dirname, "../../../.."),
  ]);
}

export function getDeploymentAvailability(options?: DeployRoutesOptions): {
  available: boolean;
  reason?: string;
  repoRoot?: string;
  scriptPath?: string;
} {
  for (const repoRoot of getCandidateRepoRoots(options?.repoRoot)) {
    const scriptPath = path.join(repoRoot, "scripts", "deploy.sh");
    try {
      fs.accessSync(scriptPath, fs.constants.X_OK);
      return {
        available: true,
        repoRoot,
        scriptPath,
      };
    } catch {
      // Try the next candidate root.
    }
  }

  return {
    available: false,
    reason:
      "scripts/deploy.sh was not found. Set YEP_DEPLOY_REPO_ROOT to the repository root to enable remote deploy actions.",
  };
}

function validateDeviceId(deviceId: unknown): string | undefined {
  if (deviceId === undefined || deviceId === null || deviceId === "") {
    return undefined;
  }
  if (typeof deviceId !== "string") {
    throw new Error("deviceId must be a string.");
  }
  if (!/^[A-Za-z0-9._:-]{1,120}$/.test(deviceId)) {
    throw new Error("deviceId contains unsupported characters.");
  }
  return deviceId;
}

function getAction(actionId: unknown): DeploymentAction {
  const action = DEPLOYMENT_ACTIONS.find((item) => item.id === actionId);
  if (!action) {
    throw new Error("Unknown deploy action.");
  }
  return action;
}

function parseRestartTargets(value: unknown): DeploymentRestartTargets {
  if (value === undefined || value === null) return {};
  if (typeof value !== "object" || Array.isArray(value)) {
    throw new Error("restartTargets must be an object.");
  }

  const input = value as Record<string, unknown>;
  const targets: DeploymentRestartTargets = {};
  if ("server" in input) targets.server = input.server === true;
  if ("codexBridge" in input) {
    targets.codexBridge = input.codexBridge === true;
  }
  if ("runtime" in input) {
    if (typeof input.runtime !== "boolean") {
      throw new Error("restartTargets.runtime must be a boolean.");
    }
    targets.runtime = input.runtime;
  }
  return targets;
}

function hasRestartTargets(targets: DeploymentRestartTargets): boolean {
  return (
    targets.server === true ||
    targets.codexBridge === true ||
    targets.runtime === true
  );
}

function buildServicesRestartArgs(targets: DeploymentRestartTargets): string[] {
  if (!hasRestartTargets(targets)) {
    throw new Error("Select at least one service to restart.");
  }

  const args = ["--restart-only"];
  if (targets.server) {
    args.push("--server-only");
  } else {
    args.push("--no-server", "--no-apk");
  }
  if (targets.codexBridge) {
    args.push("--restart-codex-bridge");
  }
  if (targets.runtime) args.push("--restart-runtime");
  return args;
}

function appendOptionalRestartTargetArgs(
  action: DeploymentAction,
  args: string[],
  targets: DeploymentRestartTargets,
): void {
  if (targets.server === false && action.supportsRestartTargets) {
    throw new Error(
      "Use the services-restart action to restart sidecars without the web/API server.",
    );
  }
  if (!hasRestartTargets(targets)) return;
  if (!action.supportsRestartTargets) {
    throw new Error(
      "Restart target options are not supported for this action.",
    );
  }

  if (targets.codexBridge) {
    args.push("--restart-codex-bridge");
  }
  if (targets.runtime) args.push("--restart-runtime");
}

export function buildDeployArgs(input: StartDeploymentRequest): {
  action: DeploymentAction;
  args: string[];
} {
  const action = getAction(input.action);
  const restartTargets = parseRestartTargets(input.restartTargets);
  if (action.id === "services-restart") {
    return {
      action,
      args: buildServicesRestartArgs(restartTargets),
    };
  }

  const args = [...action.args];
  const parsedBuildType = parseApkBuildType(input.buildType);
  const buildType = parsedBuildType ?? "release";
  const deviceId = validateDeviceId(input.deviceId);

  if (action.supportsSkipChecks && input.skipChecks) {
    args.push("--skip-checks");
  }

  if (input.allowSessionInterrupt) {
    if (action.id !== "server-dev") {
      throw new Error(
        "allowSessionInterrupt is only supported for the server-dev action.",
      );
    }
    args.push("--allow-yep-session-interrupt");
  }

  if (action.supportsBuildType || action.id === "apk-install-existing") {
    args.push(buildType === "debug" ? "--debug" : "--release");
  }

  if (action.supportsInstall && input.install === false) {
    args.push("--no-install");
  }

  if (deviceId) {
    if (!action.supportsInstall && action.id !== "apk-install-existing") {
      throw new Error("deviceId is not supported for this action.");
    }
    args.push("--device", deviceId);
  }

  appendOptionalRestartTargetArgs(action, args, restartTargets);

  return { action, args };
}

function quoteCommandArg(arg: string): string {
  return /[\s"']/u.test(arg) ? JSON.stringify(arg) : arg;
}

function getApkPath(repoRoot: string, buildType: ApkBuildType): string {
  return path.join(
    repoRoot,
    "packages",
    "mobile",
    "src-tauri",
    "gen",
    "android",
    "app",
    "build",
    "outputs",
    "apk",
    "universal",
    buildType,
    `app-universal-${buildType}.apk`,
  );
}

async function readApkInfo(
  repoRoot: string | undefined,
  buildType: ApkBuildType,
  buildTimes?: Map<ApkBuildType, string>,
): Promise<(DeploymentApkInfo & { filePath: string }) | null> {
  if (!repoRoot) return null;
  const filePath = getApkPath(repoRoot, buildType);

  try {
    const stat = await fsp.stat(filePath);
    if (!stat.isFile()) return null;

    return {
      buildType,
      fileName: path.basename(filePath),
      filePath,
      size: stat.size,
      mtimeMs: stat.mtimeMs,
      builtAt: buildTimes?.get(buildType) ?? stat.mtime.toISOString(),
      downloadPath: `/deploy/apk/download?buildType=${buildType}`,
    };
  } catch {
    return null;
  }
}

function toPublicApkInfo(
  info: DeploymentApkInfo & { filePath: string },
): DeploymentApkInfo {
  const { filePath: _filePath, ...publicInfo } = info;
  return publicInfo;
}

async function readApkArtifacts(
  repoRoot: string | undefined,
  buildTimes?: Map<ApkBuildType, string>,
): Promise<Array<DeploymentApkInfo & { filePath: string }>> {
  const artifacts = await Promise.all([
    readApkInfo(repoRoot, "release", buildTimes),
    readApkInfo(repoRoot, "debug", buildTimes),
  ]);
  return artifacts
    .filter(
      (artifact): artifact is DeploymentApkInfo & { filePath: string } =>
        !!artifact,
    )
    .sort(
      (a, b) => new Date(b.builtAt).getTime() - new Date(a.builtAt).getTime(),
    );
}

async function readLatestApkInfo(
  repoRoot: string | undefined,
  buildTimes?: Map<ApkBuildType, string>,
): Promise<(DeploymentApkInfo & { filePath: string }) | null> {
  const artifacts = await readApkArtifacts(repoRoot, buildTimes);
  return artifacts[0] ?? null;
}

function parseApkBuildType(value: unknown): ApkBuildType | undefined {
  if (value === "release" || value === "debug") return value;
  if (value === undefined || value === null || value === "") return undefined;
  throw new Error("Unsupported APK build type.");
}

function deploymentJobBuildsApk(job: DeploymentJob): boolean {
  if (job.status !== "succeeded" || !job.finishedAt) return false;
  if (job.args.includes("--no-build")) return false;
  return (
    job.action === "apk" || job.action === "apk-build" || job.action === "full"
  );
}

function getDeploymentJobApkBuildType(job: DeploymentJob): ApkBuildType {
  return job.args.includes("--debug") ? "debug" : "release";
}

function deploymentActionBuildsApk(action: DeploymentActionId): boolean {
  return action === "full" || action === "apk" || action === "apk-build";
}

async function readSuccessfulApkBuildTimes(
  dataDir: string | undefined,
  existingRecords?: DeploymentJobRecord[],
): Promise<Map<ApkBuildType, string>> {
  const records = (existingRecords ?? (await listJobRecords(dataDir))).filter(
    (record) => deploymentActionBuildsApk(record.action),
  );
  const jobs = await Promise.all(
    records.map((record) => hydrateJob(dataDir, record, { includeLog: false })),
  );
  const buildTimes = new Map<ApkBuildType, string>();

  for (const job of jobs) {
    if (!deploymentJobBuildsApk(job)) continue;
    const buildType = getDeploymentJobApkBuildType(job);
    const finishedAt = job.finishedAt;
    if (!finishedAt) continue;

    const existing = buildTimes.get(buildType);
    if (!existing || finishedAt > existing) {
      buildTimes.set(buildType, finishedAt);
    }
  }

  return buildTimes;
}

function getDeployDir(dataDir?: string): string {
  return path.join(dataDir ?? defaultDataDir(), "deploy");
}

function getJobsDir(dataDir?: string): string {
  return path.join(getDeployDir(dataDir), "jobs");
}

function getLogsDir(dataDir?: string): string {
  return path.join(getDeployDir(dataDir), "logs");
}

async function ensureDeployDirs(dataDir?: string): Promise<void> {
  const deployDir = getDeployDir(dataDir);
  const jobsDir = getJobsDir(dataDir);
  const logsDir = getLogsDir(dataDir);
  await fsp.mkdir(jobsDir, { recursive: true, mode: 0o700 });
  await fsp.mkdir(logsDir, { recursive: true, mode: 0o700 });
  await Promise.allSettled([
    fsp.chmod(deployDir, 0o700),
    fsp.chmod(jobsDir, 0o700),
    fsp.chmod(logsDir, 0o700),
  ]);
}

function getJobPath(dataDir: string | undefined, id: string): string {
  return path.join(getJobsDir(dataDir), `${id}.json`);
}

async function readJobRecord(
  dataDir: string | undefined,
  id: string,
): Promise<DeploymentJobRecord | null> {
  if (!/^[A-Za-z0-9_-]{1,80}$/u.test(id)) return null;
  try {
    const raw = await fsp.readFile(getJobPath(dataDir, id), "utf-8");
    return JSON.parse(raw) as DeploymentJobRecord;
  } catch {
    return null;
  }
}

async function writeJobRecord(
  dataDir: string | undefined,
  record: DeploymentJobRecord,
): Promise<void> {
  await ensureDeployDirs(dataDir);
  const jobPath = getJobPath(dataDir, record.id);
  const tempPath = `${jobPath}.tmp-${process.pid}-${randomUUID()}`;
  await fsp.writeFile(tempPath, `${JSON.stringify(record, null, 2)}\n`, {
    mode: 0o600,
  });
  await fsp.chmod(tempPath, 0o600).catch(() => undefined);
  await fsp.rename(tempPath, jobPath);
  await fsp.chmod(jobPath, 0o600).catch(() => undefined);
}

function isProcessRunning(pid: number | undefined): boolean {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function readLogTail(logPath: string): Promise<string> {
  try {
    const stat = await fsp.stat(logPath);
    const start = Math.max(0, stat.size - MAX_LOG_BYTES);
    const length = stat.size - start;
    const handle = await fsp.open(logPath, "r");
    try {
      const buffer = Buffer.alloc(length);
      const { bytesRead } = await handle.read(buffer, 0, length, start);
      let offset = 0;
      if (start > 0) {
        while (offset < bytesRead && (buffer.readUInt8(offset) & 0xc0) === 0x80)
          offset++;
      }
      return buffer.toString("utf-8", offset, bytesRead);
    } finally {
      await handle.close();
    }
  } catch {
    return "";
  }
}

async function readJobResult(
  resultPath: string | undefined,
): Promise<DeploymentJobResult | null> {
  if (!resultPath) return null;
  try {
    const raw = await fsp.readFile(resultPath, "utf-8");
    const result = JSON.parse(raw) as Partial<DeploymentJobResult>;
    if (
      typeof result.finishedAt !== "string" ||
      (typeof result.exitCode !== "number" && result.exitCode !== null) ||
      (typeof result.signal !== "string" && result.signal !== null)
    ) {
      return null;
    }
    return result as DeploymentJobResult;
  } catch {
    return null;
  }
}

async function hydrateJob(
  dataDir: string | undefined,
  record: DeploymentJobRecord,
  options?: { includeLog?: boolean },
): Promise<DeploymentJob> {
  const includeLog = options?.includeLog !== false;
  let current = record;
  let log: string | undefined = includeLog
    ? await readLogTail(record.logPath)
    : undefined;
  const result = await readJobResult(record.resultPath);
  const stillStarting =
    record.pid === undefined &&
    Date.now() - Date.parse(record.startedAt) < JOB_START_GRACE_MS;

  // The detached runner's result is authoritative, including records that an
  // older server incorrectly marked failed before their PID was published.
  if (result) {
    current = {
      ...record,
      status: result.exitCode === 0 ? "succeeded" : "failed",
      updatedAt: result.finishedAt,
      finishedAt: result.finishedAt,
      exitCode: result.exitCode,
      signal: result.signal,
    };
    if (
      record.status !== current.status ||
      record.finishedAt !== current.finishedAt ||
      record.exitCode !== current.exitCode ||
      record.signal !== current.signal
    ) {
      await writeJobRecord(dataDir, current);
    }
  } else if (
    record.status === "running" &&
    !stillStarting &&
    !isProcessRunning(record.pid)
  ) {
    log ??= await readLogTail(record.logPath);
    const now = new Date().toISOString();
    current = {
      ...record,
      status: log.includes("Deploy complete.") ? "succeeded" : "failed",
      updatedAt: now,
      finishedAt: now,
      exitCode: null,
      signal: null,
    };
    await writeJobRecord(dataDir, current);
  }

  const { logPath: _logPath, resultPath: _resultPath, ...job } = current;
  return includeLog ? { ...job, log: log ?? "" } : job;
}

async function listJobRecords(
  dataDir: string | undefined,
): Promise<DeploymentJobRecord[]> {
  try {
    await ensureDeployDirs(dataDir);
    const files = await fsp.readdir(getJobsDir(dataDir));
    const records = await Promise.all(
      files
        .filter((file) => file.endsWith(".json"))
        .map((file) => readJobRecord(dataDir, file.replace(/\.json$/u, ""))),
    );
    return records.filter((record): record is DeploymentJobRecord => !!record);
  } catch {
    return [];
  }
}

async function findCurrentJob(
  dataDir: string | undefined,
  existingRecords?: DeploymentJobRecord[],
): Promise<DeploymentJob | null> {
  const records = (existingRecords ?? (await listJobRecords(dataDir)))
    .filter((record) => record.status === "running")
    .sort((a, b) => b.startedAt.localeCompare(a.startedAt));
  for (const record of records) {
    const job = await hydrateJob(dataDir, record);
    if (job.status === "running") return job;
  }
  return null;
}

async function pruneOldJobs(dataDir: string | undefined): Promise<void> {
  const records = await listJobRecords(dataDir);
  records.sort((a, b) => b.startedAt.localeCompare(a.startedAt));
  for (const stale of records.slice(MAX_JOBS)) {
    await Promise.allSettled([
      fsp.unlink(getJobPath(dataDir, stale.id)),
      fsp.unlink(stale.logPath),
      ...(stale.resultPath ? [fsp.unlink(stale.resultPath)] : []),
    ]);
  }
}

async function readPackageVersion(repoRoot?: string): Promise<string | null> {
  if (!repoRoot) return null;
  try {
    const raw = await fsp.readFile(
      path.join(repoRoot, "package.json"),
      "utf-8",
    );
    const pkg = JSON.parse(raw) as { version?: string };
    return pkg.version ?? null;
  } catch {
    return null;
  }
}

async function readStagedBuildInfo(
  repoRoot?: string,
): Promise<DeploymentStatusResponse["stagedBuild"]> {
  if (!repoRoot) return null;
  try {
    const raw = await fsp.readFile(
      path.join(repoRoot, "dist", "npm-package", "build-info.json"),
      "utf-8",
    );
    const info = JSON.parse(raw) as {
      version?: string;
      buildId?: string;
      builtAt?: string;
    };
    if (!info.version || !info.buildId || !info.builtAt) return null;
    return {
      version: info.version,
      buildId: info.buildId,
      builtAt: info.builtAt,
    };
  } catch {
    return null;
  }
}

function getAdbPath(): string {
  if (process.env.ADB_PATH) return process.env.ADB_PATH;
  const androidHome =
    process.env.ANDROID_HOME || "/opt/homebrew/share/android-commandlinetools";
  return path.join(androidHome, "platform-tools", "adb");
}

function parseAdbDevices(stdout: string): AdbDevice[] {
  return stdout
    .split(/\r?\n/u)
    .slice(1)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      const [id = "", state = "", ...rest] = line.split(/\s+/u);
      const fields = new Map(
        rest
          .map((part) => part.split(":"))
          .filter((part): part is [string, string] => part.length === 2),
      );
      return {
        id,
        state,
        model: fields.get("model"),
        product: fields.get("product"),
      };
    })
    .filter((device) => device.id && device.state);
}

async function getAdbStatus(): Promise<DeploymentStatusResponse["adb"]> {
  const adbPath = getAdbPath();
  try {
    const { stdout } = await execFileAsync(adbPath, ["devices", "-l"], {
      encoding: "utf-8",
      timeout: 3000,
    });
    return {
      available: true,
      devices: parseAdbDevices(stdout),
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return {
      available: false,
      devices: [],
      error: message,
    };
  }
}

async function buildStatus(
  options?: DeployRoutesOptions,
): Promise<DeploymentStatusResponse> {
  const availability = getDeploymentAvailability(options);
  const [adb, packageVersion, stagedBuild] = await Promise.all([
    getAdbStatus(),
    readPackageVersion(availability.repoRoot),
    readStagedBuildInfo(availability.repoRoot),
  ]);
  const records = await listJobRecords(options?.dataDir);
  const currentJob = await findCurrentJob(options?.dataDir, records);
  const successfulApkBuildTimes = await readSuccessfulApkBuildTimes(
    options?.dataDir,
    records,
  );
  const apkArtifacts = await readApkArtifacts(
    availability.repoRoot,
    successfulApkBuildTimes,
  );

  return {
    ...availability,
    packageVersion,
    stagedBuild,
    actions: DEPLOYMENT_ACTIONS,
    adb,
    apk: {
      latest: apkArtifacts[0] ? toPublicApkInfo(apkArtifacts[0]) : null,
      artifacts: apkArtifacts.map(toPublicApkInfo),
    },
    currentJob,
  };
}

export async function startDeploymentJob(
  options: DeployRoutesOptions | undefined,
  input: StartDeploymentRequest,
): Promise<DeploymentJob> {
  if (deploymentStartInFlight) {
    const error = new Error("A deploy job is already starting.") as Error & {
      status?: number;
    };
    error.status = 409;
    throw error;
  }
  deploymentStartInFlight = true;

  try {
    const availability = getDeploymentAvailability(options);
    if (
      !availability.available ||
      !availability.repoRoot ||
      !availability.scriptPath
    ) {
      throw new Error(availability.reason ?? "Remote deploy is not available.");
    }

    const currentJob = await findCurrentJob(options?.dataDir);
    if (currentJob) {
      const error = new Error("A deploy job is already running.") as Error & {
        status?: number;
      };
      error.status = 409;
      throw error;
    }

    const { action, args } = buildDeployArgs(input);
    await ensureDeployDirs(options?.dataDir);

    const id = randomUUID();
    const now = new Date().toISOString();
    const logPath = path.join(getLogsDir(options?.dataDir), `${id}.log`);
    const resultPath = path.join(getJobsDir(options?.dataDir), `${id}.result`);
    const runnerPath = path.join(
      availability.repoRoot,
      "scripts",
      "run-deploy-job.mjs",
    );
    if (!fs.existsSync(runnerPath)) {
      throw new Error(`Deploy job runner was not found: ${runnerPath}`);
    }
    const command = ["scripts/deploy.sh", ...args]
      .map(quoteCommandArg)
      .join(" ");
    await fsp.writeFile(
      logPath,
      `$ ${command}\nstartedAt=${now}\nrepoRoot=${availability.repoRoot}\n\n`,
      { mode: 0o600 },
    );
    await fsp.chmod(logPath, 0o600).catch(() => undefined);

    const record: DeploymentJobRecord = {
      id,
      action: action.id,
      args,
      command,
      status: "running",
      startedAt: now,
      updatedAt: now,
      logPath,
      resultPath,
    };
    let child: ReturnType<typeof spawn>;
    try {
      const logFd = fs.openSync(logPath, "a");
      try {
        child = spawn(
          process.execPath,
          [runnerPath, resultPath, availability.scriptPath, ...args],
          {
            cwd: availability.repoRoot,
            detached: true,
            env: {
              ...process.env,
              YEP_DEPLOY_ENV_FILE_PRECEDENCE: "true",
            },
            stdio: ["ignore", logFd, logFd],
          },
        );
      } finally {
        fs.closeSync(logFd);
      }
      await once(child, "spawn");
    } catch (error) {
      const finishedAt = new Date().toISOString();
      const message = error instanceof Error ? error.message : String(error);
      fs.appendFileSync(logPath, `\n[deploy-api] spawn error: ${message}\n`);
      const failedRecord: DeploymentJobRecord = {
        ...record,
        status: "failed",
        exitCode: null,
        signal: null,
        updatedAt: finishedAt,
        finishedAt,
      };
      await writeJobRecord(options?.dataDir, failedRecord);
      return hydrateJob(options?.dataDir, failedRecord);
    }

    // Publish once, with a known-live runner PID. Polling must never see a
    // "running" record without its PID and write a false terminal state over it.
    const spawnedRecord: DeploymentJobRecord = {
      ...record,
      pid: child.pid,
      updatedAt: new Date().toISOString(),
    };

    await writeJobRecord(options?.dataDir, spawnedRecord);
    await pruneOldJobs(options?.dataDir);

    child.unref();

    return hydrateJob(options?.dataDir, spawnedRecord);
  } finally {
    deploymentStartInFlight = false;
  }
}

export function createDeployRoutes(options?: DeployRoutesOptions): Hono {
  const routes = new Hono();

  routes.get("/status", async (c) => {
    return c.json(await buildStatus(options));
  });

  routes.get("/jobs/:id", async (c) => {
    const id = c.req.param("id");
    const record = await readJobRecord(options?.dataDir, id);
    if (!record) {
      return c.json({ error: "Deploy job not found" }, 404);
    }
    return c.json({ job: await hydrateJob(options?.dataDir, record) });
  });

  routes.get("/apk/download", async (c) => {
    const availability = getDeploymentAvailability(options);
    if (!availability.available || !availability.repoRoot) {
      return c.json(
        { error: availability.reason ?? "Remote deploy is not available." },
        404,
      );
    }

    let artifact: (DeploymentApkInfo & { filePath: string }) | null;
    try {
      const buildType = parseApkBuildType(c.req.query("buildType"));
      const successfulApkBuildTimes = await readSuccessfulApkBuildTimes(
        options?.dataDir,
      );
      artifact = buildType
        ? await readApkInfo(
            availability.repoRoot,
            buildType,
            successfulApkBuildTimes,
          )
        : await readLatestApkInfo(
            availability.repoRoot,
            successfulApkBuildTimes,
          );
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return c.json({ error: message }, 400);
    }

    if (!artifact) {
      return c.json({ error: "APK artifact not found." }, 404);
    }

    c.header("Content-Type", "application/vnd.android.package-archive");
    c.header("Content-Length", artifact.size.toString());
    c.header(
      "Content-Disposition",
      `attachment; filename="${artifact.fileName}"`,
    );
    c.header("Cache-Control", "no-store");

    return stream(c, async (s) => {
      const readable = fs.createReadStream(artifact.filePath);
      for await (const chunk of readable) {
        await s.write(chunk);
      }
    });
  });

  routes.post("/jobs", async (c) => {
    try {
      const body = await c.req.json<StartDeploymentRequest>().catch(() => ({}));
      const job = await startDeploymentJob(options, body);
      return c.json({ job }, 202);
    } catch (err) {
      const status =
        typeof (err as { status?: unknown }).status === "number"
          ? ((err as { status: number }).status as 400 | 409 | 500)
          : 400;
      const message = err instanceof Error ? err.message : String(err);
      return c.json({ error: message }, status);
    }
  });

  return routes;
}
