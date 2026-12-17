import { existsSync, promises as fs } from "fs";
import { randomUUID } from "crypto";
import * as path from "path";
import { env } from "./env";
import {
  adaptCustomScript,
  buildFlatcamScript,
  extractMeaningfulLogs,
  FlatcamOutputItem,
  FlatcamRunOptions,
  formatSupportedPatternsHint,
  GerberLayerKey,
  MatchedGerberFile,
  matchGerberFiles,
  parseLayerErrors,
  runFlatcamScript,
} from "./runner";

export type FileConversionStatus = "pending" | "processing" | "done" | "error";
export type JobStatus = "queued" | "running" | "completed" | "failed";

export interface JobFileSnapshot {
  filename: string;
  layer: GerberLayerKey | "custom";
  label: string;
  outputFile: string;
  mode: "cutout" | "isolate" | "follow" | "custom";
  cadFormat?: "eagle" | "altium";
  status: FileConversionStatus;
  startedAt?: string;
  finishedAt?: string;
  durationMs?: number;
  error?: string;
  hasOutput: boolean;
  outputSize?: number;
}

export interface FlatcamJobSnapshot {
  jobId: string;
  status: JobStatus;
  createdAt: string;
  startedAt?: string;
  finishedAt?: string;
  totalFiles: number;
  completedFiles: number;
  failedFiles: number;
  files: JobFileSnapshot[];
  matchedFiles: MatchedGerberFile[];
  unmatchedFiles: string[];
  warnings?: string[];
  outputs?: FlatcamOutputItem[];
  logs?: string;
  error?: string;
}

export type CreateJobResult =
  | { ok: true; snapshot: FlatcamJobSnapshot }
  | { ok: false; status: number; error: string; unmatchedFiles?: string[] };

interface InternalJob {
  id: string;
  shortId: string;
  status: JobStatus;
  createdAt: string;
  startedAt?: string;
  finishedAt?: string;
  finishedAtMs?: number;
  files: JobFileSnapshot[];
  matchedFiles: MatchedGerberFile[];
  unmatchedFiles: string[];
  warnings: string[];
  outputsByName: Map<string, FlatcamOutputItem>;
  logs: string[];
  error?: string;
  listeners: Set<(snapshot: FlatcamJobSnapshot) => void>;
}

const JOB_TTL_MS = 60 * 60 * 1000;
const jobs = new Map<string, InternalJob>();

const pruneOldJobs = () => {
  const cutoff = Date.now() - JOB_TTL_MS;
  for (const [id, job] of jobs.entries()) {
    if (job.finishedAtMs && job.finishedAtMs < cutoff) {
      jobs.delete(id);
    }
  }
};

const toSnapshot = (job: InternalJob, includeOutputs = false): FlatcamJobSnapshot => {
  const completedFiles = job.files.filter((f) => f.status === "done").length;
  const failedFiles = job.files.filter((f) => f.status === "error").length;

  const snapshot: FlatcamJobSnapshot = {
    jobId: job.id,
    status: job.status,
    createdAt: job.createdAt,
    startedAt: job.startedAt,
    finishedAt: job.finishedAt,
    totalFiles: job.files.length,
    completedFiles,
    failedFiles,
    files: job.files.map((f) => ({ ...f })),
    matchedFiles: job.matchedFiles,
    unmatchedFiles: job.unmatchedFiles,
    warnings: job.warnings.length > 0 ? [...job.warnings] : undefined,
    error: job.error,
  };

  if (includeOutputs) {
    snapshot.outputs = Array.from(job.outputsByName.values());
    snapshot.logs = job.logs.join("\n");
  }

  return snapshot;
};

const notifyListeners = (job: InternalJob) => {
  if (job.listeners.size === 0) return;
  const snapshot = toSnapshot(job, false);
  for (const listener of job.listeners) {
    try {
      listener(snapshot);
    } catch {
      // Ignore listener delivery errors
    }
  }
};

export const getJobSnapshot = (jobId: string, includeOutputs = false): FlatcamJobSnapshot | null => {
  const job = jobs.get(jobId);
  if (!job) return null;
  return toSnapshot(job, includeOutputs);
};

export const getJobOutput = (jobId: string, outputName: string): FlatcamOutputItem | null => {
  const job = jobs.get(jobId);
  if (!job) return null;
  return job.outputsByName.get(outputName) ?? null;
};

export const subscribeToJob = (
  jobId: string,
  listener: (snapshot: FlatcamJobSnapshot) => void
): (() => void) | null => {
  const job = jobs.get(jobId);
  if (!job) return null;
  job.listeners.add(listener);
  return () => {
    job.listeners.delete(listener);
  };
};

const processMatchedLayer = async (
  job: InternalJob,
  item: MatchedGerberFile,
  fileState: JobFileSnapshot,
  index: number,
  inputDir: string,
  outputDir: string,
  tmpDir: string,
  diaWidth: number
): Promise<void> => {
  const total = job.files.length;
  const logPrefix = `[Job ${job.shortId} | ${item.filename}]`;

  fileState.status = "processing";
  fileState.startedAt = new Date().toISOString();
  notifyListeners(job);

  console.info(
    `[Job ${job.shortId}] [${index + 1}/${total}] Starting ${item.filename} (${item.label} -> ${item.outputFile})`
  );

  const script = buildFlatcamScript([item], inputDir, outputDir, diaWidth);
  const scriptPath = path.join(tmpDir, `job-${item.layer}.flatscript`);
  await fs.writeFile(scriptPath, script, "utf8");

  const { exitCode, logs, durationMs } = await runFlatcamScript({
    scriptPath,
    cwd: tmpDir,
    logPrefix,
  });

  job.logs.push(`=== ${item.filename} (${item.outputFile}) ===\n${logs}`);
  fileState.durationMs = durationMs;
  fileState.finishedAt = new Date().toISOString();

  const outputPath = path.join(outputDir, item.outputFile);
  if (existsSync(outputPath)) {
    const content = await fs.readFile(outputPath, "utf8");
    job.outputsByName.set(item.outputFile, { name: item.outputFile, content });
    fileState.status = "done";
    fileState.hasOutput = true;
    fileState.outputSize = content.length;

    const elapsedSec = (durationMs / 1000).toFixed(1);
    console.info(
      `[Job ${job.shortId}] [${index + 1}/${total}] Finished ${item.filename} in ${elapsedSec}s -> ${item.outputFile} (${content.length} bytes)`
    );
    notifyListeners(job);
    return;
  }

  const layerErrors = parseLayerErrors(logs);
  const meaningfulLogs = extractMeaningfulLogs(logs);
  const layerError = layerErrors.get(item.filename);
  const isEmptyGerber = logs.includes("Object is not Gerber file or empty");

  if (isEmptyGerber) {
    const warningMsg = `Skipped ${item.filename} (empty Gerber layer)`;
    fileState.status = "done";
    fileState.hasOutput = false;
    job.warnings.push(warningMsg);

    const elapsedSec = (durationMs / 1000).toFixed(1);
    console.warn(`[Job ${job.shortId}] [${index + 1}/${total}] ${warningMsg} in ${elapsedSec}s`);
    notifyListeners(job);
    return;
  }

  let errorMsg = layerError
    ? `Skipped ${item.filename} (${layerError})`
    : exitCode !== 0
      ? `FlatCAM exited with code ${exitCode} while processing ${item.filename}.`
      : `No G-code was generated for ${item.filename} (expected ${item.outputFile}). The Gerber layer may be empty or could not be isolated with diaWidth=${diaWidth}.`;

  if (!layerError && meaningfulLogs) {
    errorMsg += `\n${meaningfulLogs}`;
  }

  fileState.status = "error";
  fileState.error = errorMsg;
  job.warnings.push(errorMsg.split("\n")[0]);

  const elapsedSec = (durationMs / 1000).toFixed(1);
  console.warn(`[Job ${job.shortId}] [${index + 1}/${total}] Failed ${item.filename} in ${elapsedSec}s: ${errorMsg.split("\n")[0]}`);
  notifyListeners(job);
};

const processCustomScript = async (
  job: InternalJob,
  customScript: string,
  fileState: JobFileSnapshot,
  outputDir: string,
  tmpDir: string
): Promise<void> => {
  const logPrefix = `[Job ${job.shortId} | custom]`;

  fileState.status = "processing";
  fileState.startedAt = new Date().toISOString();
  notifyListeners(job);

  const script = adaptCustomScript(customScript, outputDir);
  const scriptPath = path.join(tmpDir, "job-custom.flatscript");
  await fs.writeFile(scriptPath, script, "utf8");

  const { exitCode, logs, durationMs } = await runFlatcamScript({
    scriptPath,
    cwd: tmpDir,
    logPrefix,
  });

  job.logs.push(logs);
  fileState.durationMs = durationMs;
  fileState.finishedAt = new Date().toISOString();

  const outputFiles = existsSync(outputDir) ? await fs.readdir(outputDir) : [];
  for (const filename of outputFiles) {
    if (!filename.endsWith(".gcode")) continue;
    const content = await fs.readFile(path.join(outputDir, filename), "utf8");
    job.outputsByName.set(filename, { name: filename, content });
  }

  if (job.outputsByName.size > 0) {
    fileState.status = "done";
    fileState.hasOutput = true;
    notifyListeners(job);
    return;
  }

  const meaningfulLogs = extractMeaningfulLogs(logs);
  fileState.status = "error";
  fileState.error =
    `FlatCAM exited with code ${exitCode} and produced no G-code files.` +
    (meaningfulLogs ? `\n${meaningfulLogs}` : "");
  notifyListeners(job);
};

const runJobInBackground = async (
  job: InternalJob,
  options: FlatcamRunOptions,
  diaWidth: number
): Promise<void> => {
  const jobStartMs = Date.now();
  const tmpDir = await fs.mkdtemp(path.join("/tmp", `flatcam-job-${job.shortId}-`));
  const inputDir = path.join(tmpDir, "inputs");
  const outputDir = path.join(tmpDir, "outputs");

  await fs.mkdir(inputDir, { recursive: true });
  await fs.mkdir(outputDir, { recursive: true });

  job.status = "running";
  job.startedAt = new Date().toISOString();
  notifyListeners(job);

  try {
    const gerberSubdir = path.join(inputDir, "GerberFiles");
    if (options.customScript) {
      await fs.mkdir(gerberSubdir, { recursive: true });
    }

    for (const f of options.files) {
      const sanitizedName = path.basename(f.filename);
      await fs.writeFile(path.join(inputDir, sanitizedName), f.content, "utf8");
      if (options.customScript) {
        await fs.writeFile(path.join(gerberSubdir, sanitizedName), f.content, "utf8");
      }
    }

    if (options.customScript) {
      await processCustomScript(job, options.customScript, job.files[0], outputDir, tmpDir);
    } else {
      const concurrency = Math.min(env.FLATCAM_CONCURRENCY, job.matchedFiles.length || 1);
      console.info(
        `[Job ${job.shortId}] Processing ${job.matchedFiles.length} file(s) with concurrency=${concurrency}: [${job.matchedFiles.map((m) => m.filename).join(", ")}]`
      );

      let nextIndex = 0;
      const worker = async () => {
        while (true) {
          const idx = nextIndex++;
          if (idx >= job.matchedFiles.length) return;
          await processMatchedLayer(
            job,
            job.matchedFiles[idx],
            job.files[idx],
            idx,
            inputDir,
            outputDir,
            tmpDir,
            diaWidth
          );
        }
      };

      await Promise.all(Array.from({ length: concurrency }, () => worker()));
    }

    const totalOutputs = job.outputsByName.size;
    if (totalOutputs > 0) {
      job.status = "completed";
    } else {
      job.status = "failed";
      const fileErrors = job.files
        .filter((f) => f.error)
        .map((f) => f.error)
        .join("\n\n");
      job.error = fileErrors || "FlatCAM produced no G-code files.";
    }

    job.finishedAtMs = Date.now();
    job.finishedAt = new Date(job.finishedAtMs).toISOString();

    const totalSec = ((job.finishedAtMs - jobStartMs) / 1000).toFixed(1);
    console.info(
      `[Job ${job.shortId}] Finished in ${totalSec}s (status=${job.status}, outputs=${totalOutputs}/${job.files.length})`
    );
    notifyListeners(job);
  } catch (err: any) {
    job.status = "failed";
    job.error = err?.message || String(err);
    job.finishedAtMs = Date.now();
    job.finishedAt = new Date(job.finishedAtMs).toISOString();
    console.error(`[Job ${job.shortId}] Unexpected failure:`, err);
    notifyListeners(job);
  } finally {
    try {
      await fs.rm(tmpDir, { recursive: true, force: true });
    } catch {
      // Ignore cleanup error
    }
  }
};

export const createFlatcamJob = (options: FlatcamRunOptions): CreateJobResult => {
  pruneOldJobs();

  if (!options.files || options.files.length === 0) {
    return {
      ok: false,
      status: 400,
      error: "No Gerber files were provided for FlatCAM processing.",
      unmatchedFiles: [],
    };
  }

  const diaWidth = options.diaWidth ?? 0.20188;
  const { matched, unmatched, duplicates } = matchGerberFiles(options.files, {
    cadType: options.cadType,
    pcbName: options.pcbName,
  });

  if (!options.customScript && matched.length === 0) {
    return {
      ok: false,
      status: 400,
      unmatchedFiles: unmatched,
      error:
        `None of the uploaded file(s) matched a supported Gerber layer: ${unmatched.join(", ")}.\n` +
        `Expected filename patterns (Eagle or Altium):\n${formatSupportedPatternsHint()}`,
    };
  }

  if (!existsSync(env.FLATCAM_BIN)) {
    return {
      ok: false,
      status: 500,
      unmatchedFiles: unmatched,
      error: `FlatCAM binary not found at '${env.FLATCAM_BIN}'. Check the FLATCAM_BIN environment variable.`,
    };
  }

  const warnings: string[] = duplicates.map(
    (dup) => `Multiple files matched ${dup.label}; used ${dup.chosen} (ignored ${dup.ignored.join(", ")})`
  );

  const id = randomUUID();
  const shortId = id.slice(0, 8);
  const files: JobFileSnapshot[] = options.customScript
    ? [
        {
          filename: "custom.flatscript",
          layer: "custom",
          label: "Custom Script",
          outputFile: "custom",
          mode: "custom",
          status: "pending",
          hasOutput: false,
        },
      ]
    : matched.map((m) => ({
        filename: m.filename,
        layer: m.layer,
        label: m.label,
        outputFile: m.outputFile,
        mode: m.mode,
        cadFormat: m.cadFormat,
        status: "pending",
        hasOutput: false,
      }));

  const job: InternalJob = {
    id,
    shortId,
    status: "queued",
    createdAt: new Date().toISOString(),
    files,
    matchedFiles: matched,
    unmatchedFiles: unmatched,
    warnings,
    outputsByName: new Map(),
    logs: [],
    listeners: new Set(),
  };

  jobs.set(id, job);
  console.info(
    `[Job ${shortId}] Queued ${files.length} file(s): [${files.map((f) => `${f.filename}->${f.outputFile}`).join(", ")}]`
  );

  // Start processing asynchronously without blocking the HTTP response
  void runJobInBackground(job, options, diaWidth);

  return { ok: true, snapshot: toSnapshot(job, false) };
};
