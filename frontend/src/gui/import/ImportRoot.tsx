import { Component, createEffect, createSignal, For, onCleanup, onMount, Show } from "solid-js";
import './style.less';
import Row from "./Row";
import { Upload } from "../../logic/upload";
import { ScreenProps } from "../../logic/screens";
import { useProject } from "../ProjectContext";
import { getCookie } from "../../logic/cookies";
import {
  AiFillCheckCircle,
  AiOutlineClockCircle,
  AiOutlineClose,
  AiOutlineCloudUpload,
  AiOutlineCode,
  AiOutlineDelete,
  AiOutlineDown,
  AiOutlineExclamationCircle,
  AiOutlineInfoCircle,
  AiOutlineRight
} from "solid-icons/ai";
import LoadingIcon from "../components/LoadingIcon";

type FileConversionStatus = "pending" | "processing" | "done" | "error";

interface JobFileSnapshot {
  filename: string;
  layer: string;
  label: string;
  outputFile: string;
  status: FileConversionStatus;
  durationMs?: number;
  error?: string;
  hasOutput: boolean;
}

interface FlatcamJobSnapshot {
  jobId: string;
  status: "queued" | "running" | "completed" | "failed";
  totalFiles: number;
  completedFiles: number;
  failedFiles: number;
  files: JobFileSnapshot[];
  warnings?: string[];
  outputs?: { name: string; content: string }[];
  logs?: string;
  error?: string;
}

type Props = ScreenProps & {
  showManualFlatcam?: boolean;
  onToggleManualFlatcam?: () => void;
};

const ImportRoot: Component<Props> = (props) => {
  const { project, touchProject, projectVersion, clearProject, clearFileType } = useProject();
  const [uploads, setUploads] = createSignal<Upload.Type[]>([]);
  const [isDraggingOver, setIsDraggingOver] = createSignal(false);
  const [isGeneratingGcode, setIsGeneratingGcode] = createSignal(false);
  const [backendAvailable, setBackendAvailable] = createSignal(false);
  const [statusMessage, setStatusMessage] = createSignal<string>("");
  const [errorMessage, setErrorMessage] = createSignal<string>("");
  const [jobFiles, setJobFiles] = createSignal<JobFileSnapshot[]>([]);
  const [showSkippedFiles, setShowSkippedFiles] = createSignal(false);
  let isProcessing = false;
  let fileInputRef: HTMLInputElement | undefined;
  let activeJobCleanup: (() => void) | undefined;

  onCleanup(() => {
    activeJobCleanup?.();
  });

  // Check backend FlatCAM API availability
  onMount(async () => {
    try {
      const res = await fetch("/api/health");
      if (res.ok) {
        setBackendAvailable(true);
      }
    } catch {
      setBackendAvailable(false);
    }
  });

  createEffect(() => {
    if (!project.path) {
      const storedPath = localStorage.getItem("project.lastPath")
        || localStorage.getItem("project.eagle.path")
        || localStorage.getItem("project.altium.path")
        || getCookie("project.camDirectory");
      project.path = storedPath || undefined;
    }
  });

  const handleFiles = (files: File[]) => {
    if (!files || files.length === 0) return;
    setErrorMessage("");
    const incomingNames = new Set(files.map(f => f.name));
    setUploads(prev => [
      ...prev.filter(u => !incomingNames.has(u.file.name)),
      ...files.map(it => ({
        file: it,
        status: "waiting",
      } as Upload.Type)),
    ]);
    processUploads();
  };

  const onFilesChange = async (e: Event) => {
    const input = e.target as HTMLInputElement;
    const files = Array.from(input.files ?? []);
    handleFiles(files);
    input.value = "";
  };

  const processUploads = async () => {
    if (isProcessing) return;
    isProcessing = true;
    try {
      while (true) {
        const nextUpload = uploads().find(it => it.status === "waiting");
        if (!nextUpload) break;

        nextUpload.status = "reading";
        setUploads(prev => [...prev]);

        try {
          nextUpload.content = (await nextUpload.file.text()).replace(/\r/g, "");

          try {
            if (nextUpload.file.name.match(Upload.fileMatchers.drill)) {
              Upload.recalculateDrills(project, uploads());
            } else {
              Upload.processFile(project, nextUpload.file.name, nextUpload.content);
            }
          } catch (error) {
            alert(`Error during processing of file '${nextUpload.file.name}':\n\n${error}`);
          }
        } catch (error) {
          alert(`Error during reading of file '${nextUpload.file.name}':\n\n${error}`);
        }

        nextUpload.status = "done";
        setUploads(prev => [...prev]);
        touchProject();
      }
    } finally {
      isProcessing = false;
    }
  };

  const removeUploadedFile = (fileName: string) => {
    const remaining = uploads().filter(u => u.file.name !== fileName);
    setUploads(remaining);
    Upload.removeFile(project, fileName, remaining);
    touchProject();
  };

  const removeRowCategory = (key: string) => {
    const matcher = (Upload.fileMatchers as any)[key];
    if (matcher) {
      setUploads(prev => prev.filter(u => !u.file.name.match(matcher)));
    }
    clearFileType(key);
  };

  const resetAllUploads = () => {
    if (!confirm("Are you sure you want to remove all uploaded files and reset project data?")) return;
    setUploads([]);
    clearProject();
    if (fileInputRef) {
      fileInputRef.value = "";
    }
    setErrorMessage("");
    setJobFiles([]);
    setShowSkippedFiles(false);
    setStatusMessage("All uploaded files have been reset.");
    setTimeout(() => setStatusMessage(""), 4000);
  };

  const hasAnyFiles = () => {
    projectVersion();
    return uploads().length > 0 || Upload.isProjectAvailable(project);
  };

  const totalActiveFilesCount = () => {
    projectVersion();
    if (uploads().length > 0) return uploads().length;
    let count = 0;
    if (project.profile?.length > 0) count++;
    if (project.traces_top?.length > 0) count++;
    if (project.traces_bottom?.length > 0) count++;
    if (project.silkscreen_top?.length > 0) count++;
    if (project.silkscreen_bottom?.length > 0) count++;
    if (project.soldermask_top?.length > 0) count++;
    if (project.soldermask_bottom?.length > 0) count++;
    if (project.drills?.length > 0) count++;
    if (Upload.isBoardAvailable(project.board)) count++;
    return count;
  };

  const unassignedUploads = () => {
    projectVersion();
    return uploads().filter(u => {
      return !Object.keys(Upload.fileMatchers).some(key => {
        const matcher = (Upload.fileMatchers as any)[key];
        return u.file.name.match(matcher);
      });
    });
  };

  const getJobFileStatus = (filename: string): JobFileSnapshot | undefined =>
    jobFiles().find(jf => jf.filename === filename);

  const selectedGerberMap = () =>
    Upload.getSelectedGerberMap(unassignedUploads().map(u => u.file.name));

  const activeUnassignedUploads = () => {
    const list = unassignedUploads();
    if (jobFiles().length > 0) {
      return list.filter(u => Boolean(getJobFileStatus(u.file.name)));
    }
    const selected = selectedGerberMap();
    return list.filter(u => selected.has(u.file.name));
  };

  const skippedUnassignedUploads = () => {
    const list = unassignedUploads();
    if (jobFiles().length > 0) {
      return list.filter(u => !getJobFileStatus(u.file.name));
    }
    const selected = selectedGerberMap();
    return list.filter(u => !selected.has(u.file.name));
  };

  // Detect whether uploaded files contain Gerber (.gbr) files that can be processed with FlatCAM
  // (exclude drill .gbr files which are already parsed directly by the drill processor)
  const uploadedGerberFiles = () => {
    const selected = selectedGerberMap();
    return uploads().filter(
      u => u.file.name.match(/\.(gbr|ger|pho)$/i) && !u.file.name.match(Upload.fileMatchers.drill) && u.content && selected.has(u.file.name)
    );
  };

  const ingestOutput = (out: { name: string; content: string }) => {
    Upload.processFile(project, out.name, out.content);
    const fakeFile = new File([out.content], out.name, { type: "text/plain" });
    setUploads(prev => [
      ...prev.filter(u => u.file.name !== out.name),
      { file: fakeFile, content: out.content, status: "done" },
    ]);
    touchProject();
  };

  const trackFlatcamJob = (initial: FlatcamJobSnapshot): Promise<FlatcamJobSnapshot> => {
    return new Promise((resolve, reject) => {
      const jobId = initial.jobId;
      const fetchedOutputs = new Set<string>();
      const inFlightOutputs = new Set<string>();
      let settled = false;
      let ws: WebSocket | undefined;
      let pollTimer: number | undefined;

      const cleanup = () => {
        if (pollTimer !== undefined) {
          window.clearInterval(pollTimer);
          pollTimer = undefined;
        }
        if (ws && ws.readyState < WebSocket.CLOSING) {
          ws.close();
        }
        if (activeJobCleanup === cleanup) {
          activeJobCleanup = undefined;
        }
      };

      activeJobCleanup?.();
      activeJobCleanup = cleanup;

      const fetchCompletedOutputs = async (snapshot: FlatcamJobSnapshot) => {
        const pendingFetches = snapshot.files
          .filter(f => f.status === "done" && f.hasOutput && !fetchedOutputs.has(f.outputFile) && !inFlightOutputs.has(f.outputFile))
          .map(async (f) => {
            inFlightOutputs.add(f.outputFile);
            try {
              const res = await fetch(`/api/flatcam/jobs/${encodeURIComponent(jobId)}/outputs/${encodeURIComponent(f.outputFile)}`);
              if (!res.ok) return;
              const out: { name: string; content: string } = await res.json();
              fetchedOutputs.add(f.outputFile);
              ingestOutput(out);
            } finally {
              inFlightOutputs.delete(f.outputFile);
            }
          });
        await Promise.all(pendingFetches);
      };

      const handleSnapshot = async (snapshot: FlatcamJobSnapshot) => {
        if (settled) return;
        setJobFiles(snapshot.files);

        const activeCount = snapshot.files.filter(f => f.status === "processing").length;
        setStatusMessage(
          `Generating G-code (${snapshot.completedFiles}/${snapshot.totalFiles} done` +
          (activeCount > 0 ? `, ${activeCount} processing` : "") +
          `)...`
        );

        await fetchCompletedOutputs(snapshot);

        if (snapshot.status === "completed" || snapshot.status === "failed") {
          settled = true;
          cleanup();
          resolve(snapshot);
        }
      };

      const pollOnce = async () => {
        if (settled) return;
        try {
          const res = await fetch(`/api/flatcam/jobs/${encodeURIComponent(jobId)}`);
          if (!res.ok) {
            throw new Error(`Failed to fetch job status (${res.status})`);
          }
          const snapshot: FlatcamJobSnapshot = await res.json();
          await handleSnapshot(snapshot);
        } catch (err) {
          if (settled) return;
          settled = true;
          cleanup();
          reject(err);
        }
      };

      const startPollingFallback = () => {
        if (settled || pollTimer !== undefined) return;
        void pollOnce();
        pollTimer = window.setInterval(() => {
          void pollOnce();
        }, 1500);
      };

      void handleSnapshot(initial);

      try {
        const wsProtocol = window.location.protocol === "https:" ? "wss:" : "ws:";
        ws = new WebSocket(`${wsProtocol}//${window.location.host}/api/flatcam/jobs/${encodeURIComponent(jobId)}/ws`);
        ws.onmessage = (event) => {
          try {
            const snapshot: FlatcamJobSnapshot = JSON.parse(event.data);
            void handleSnapshot(snapshot);
          } catch {
            // Ignore malformed message
          }
        };
        ws.onerror = () => {
          startPollingFallback();
        };
        ws.onclose = () => {
          if (!settled) {
            startPollingFallback();
          }
        };
      } catch {
        startPollingFallback();
      }
    });
  };

  const generateGcodeWithFlatcam = async () => {
    const gerbers = uploadedGerberFiles();
    if (gerbers.length === 0) {
      alert("Please upload at least one Gerber file (.gbr) to run FlatCAM.");
      return;
    }

    setIsGeneratingGcode(true);
    setErrorMessage("");
    setJobFiles([]);
    setShowSkippedFiles(false);
    setStatusMessage("Starting FlatCAM conversion job...");

    try {
      const diaWidth = 0.20188;

      const payload = {
        diaWidth,
        files: gerbers.map(g => ({
          filename: g.file.name,
          content: g.content!,
        })),
      };

      const response = await fetch("/api/flatcam/generate", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });

      const initial: FlatcamJobSnapshot & { success?: boolean } = await response.json();
      if (!response.ok || !initial.jobId) {
        const primaryError = initial.error || "FlatCAM failed to start G-code generation.";
        throw new Error(primaryError);
      }

      const finalSnapshot = await trackFlatcamJob(initial);
      if (finalSnapshot.status === "failed") {
        let fullSnapshot = finalSnapshot;
        try {
          const detailRes = await fetch(`/api/flatcam/jobs/${encodeURIComponent(finalSnapshot.jobId)}?includeOutputs=true`);
          if (detailRes.ok) {
            fullSnapshot = await detailRes.json();
          }
        } catch {
          // Ignore detail fetch failure
        }
        if (fullSnapshot.logs) {
          console.error("FlatCAM raw logs:\n", fullSnapshot.logs);
        }
        const primaryError = fullSnapshot.error || "FlatCAM failed to generate G-code.";
        const includeLogs =
          fullSnapshot.logs &&
          !primaryError.includes("FlatCAM details:") &&
          !primaryError.includes("FlatCAM output:");
        const fullError = includeLogs ? `${primaryError}\n\nLogs:\n${fullSnapshot.logs}` : primaryError;
        throw new Error(fullError);
      }

      const warningSuffix =
        Array.isArray(finalSnapshot.warnings) && finalSnapshot.warnings.length > 0
          ? ` (${finalSnapshot.warnings.join("; ")})`
          : "";
      setStatusMessage(
        `Successfully generated ${finalSnapshot.completedFiles} G-code file(s) with FlatCAM!${warningSuffix}`
      );
      if (!warningSuffix) {
        setTimeout(() => setStatusMessage(""), 5000);
      }
    } catch (err: any) {
      const details = err.message || String(err);
      console.error(`FlatCAM Generation Error:\n\n${details}`);
      setErrorMessage(details);
      setStatusMessage("");
      alert(
        `FlatCAM Generation Error:\n\n${details}\n\nYou can also manually generate the necessary files using the 'Manual G-code File Generation' option.`
      );
    } finally {
      setIsGeneratingGcode(false);
    }
  };

  onMount(() => {
    let dragCounter = 0;

    const onDragEnter = (e: DragEvent) => {
      e.preventDefault();
      if (e.dataTransfer?.types?.includes("Files")) {
        dragCounter++;
        setIsDraggingOver(true);
      }
    };

    const onDragOver = (e: DragEvent) => {
      e.preventDefault();
      if (e.dataTransfer) {
        e.dataTransfer.dropEffect = "copy";
      }
    };

    const onDragLeave = (e: DragEvent) => {
      e.preventDefault();
      dragCounter--;
      if (dragCounter <= 0) {
        dragCounter = 0;
        setIsDraggingOver(false);
      }
    };

    const onDrop = (e: DragEvent) => {
      e.preventDefault();
      dragCounter = 0;
      setIsDraggingOver(false);

      const files = Array.from(e.dataTransfer?.files ?? []);
      if (files.length > 0) {
        handleFiles(files);
      }
    };

    window.addEventListener("dragenter", onDragEnter);
    window.addEventListener("dragover", onDragOver);
    window.addEventListener("dragleave", onDragLeave);
    window.addEventListener("drop", onDrop);

    onCleanup(() => {
      window.removeEventListener("dragenter", onDragEnter);
      window.removeEventListener("dragover", onDragOver);
      window.removeEventListener("dragleave", onDragLeave);
      window.removeEventListener("drop", onDrop);
    });
  });

  const isAvailable = () => {
    projectVersion();
    return Upload.isProjectAvailable(project) || uploads().length > 0;
  };

  return <div class={"Import"}>
    {isDraggingOver() && (
      <div class={"global-dropzone-overlay"}>
        <div class={"dropzone-content"}>
          <AiOutlineCloudUpload class={"dropzone-icon"} />
          <h2>Drop files anywhere to upload</h2>
          <p>Drop EAGLE and/or Altium Gerber (.gbr), drill (.xln, *_Drill.gbr), board (.brd, .PcbDoc), or FlatCAM (.gcode) files here</p>
        </div>
      </div>
    )}

    <div class={"direct-upload-info-box"}>
      <div class={"info-box-header"}>
        <span class={"info-box-title"}>
          <AiOutlineInfoCircle size={18} />
          Direct Gerber Upload
        </span>
        {props.onToggleManualFlatcam && (
          <button
            type="button"
            class={`manual-gen-toggle-btn ${props.showManualFlatcam ? "active" : ""}`}
            onClick={props.onToggleManualFlatcam}
            title={"Toggle manual FlatCAM command generation"}
          >
            <AiOutlineCode size={16} />
            <span>{props.showManualFlatcam ? "Hide Manual FlatCAM Generation" : "Manual G-code File Generation"}</span>
          </button>
        )}
      </div>
      <p class={"info-box-description"}>
        You can upload your EAGLE and/or Altium Gerber files (<code>.gbr</code>), drill files (<code>.xln</code> / <code>*_Drill.gbr</code>),
        and board file (<code>.brd</code> / <code>.PcbDoc</code>) directly — even mixed together.
        If automatic processing does not work, you can choose to manually generate the necessary files for upload in
        FlatCAM.
      </p>
    </div>

    <div class={"import-toolbar"}>
      <div class={"toolbar-left"}>
        <Show when={hasAnyFiles()}>
          <span class={"active-count-label"}>
            {totalActiveFilesCount()} active file{totalActiveFilesCount() === 1 ? "" : "s"}
          </span>
        </Show>
      </div>

      <div class={"toolbar-right"}>
        <Show when={hasAnyFiles()}>
          <button
            type="button"
            class={"reset-files-btn"}
            onClick={resetAllUploads}
            title={"Remove all uploaded files and reset project"}
          >
            <AiOutlineDelete size={15} />
            <span>Reset all files</span>
          </button>
        </Show>
      </div>
    </div>

    <input ref={fileInputRef}
           type={"file"}
           name={"files"}
           onChange={onFilesChange}
           multiple={true} />

    <Show when={unassignedUploads().length > 0}>
      <div class={"unassigned-files-card"}>
        <div class={"unassigned-header"}>
          <span>Uploaded Files to Convert / Unmatched ({activeUnassignedUploads().length})</span>
        </div>
        <Show when={activeUnassignedUploads().length > 0}>
          <div class={"unassigned-file-list"}>
            <For each={activeUnassignedUploads()}>
              {(u) => {
                const jf = () => getJobFileStatus(u.file.name);
                const targetOutput = () => jf()?.outputFile ?? selectedGerberMap().get(u.file.name);
                const rowStatusClass = () => (jf() ? `status-${jf()!.status}` : "");
                return (
                  <div class={`unassigned-file-row ${rowStatusClass()}`} title={jf()?.error || u.file.name}>
                    <Show when={jf()}>
                      {(jobFile) => (
                        <span class={"job-file-icon"}>
                          {jobFile().status === "processing" && <LoadingIcon />}
                          {jobFile().status === "done" && <AiFillCheckCircle />}
                          {jobFile().status === "error" && <AiOutlineExclamationCircle />}
                          {jobFile().status === "pending" && <AiOutlineClockCircle />}
                        </span>
                      )}
                    </Show>
                    <span class={"unassigned-file-name"}>{u.file.name}</span>
                    <Show when={targetOutput()}>
                      {(outputName) => (
                        <>
                          <span class={"job-file-arrow"}>&rarr;</span>
                          <span class={"job-file-output"}>{outputName()}</span>
                        </>
                      )}
                    </Show>
                    <Show when={jf()}>
                      {(jobFile) => (
                        <span class={"job-file-state"}>
                          {jobFile().status === "pending" && "Queued"}
                          {jobFile().status === "processing" && "Converting..."}
                          {jobFile().status === "done" && (
                            jobFile().durationMs !== undefined
                              ? `Done (${(jobFile().durationMs! / 1000).toFixed(1)}s)`
                              : "Done"
                          )}
                          {jobFile().status === "error" && "Failed"}
                        </span>
                      )}
                    </Show>
                    <button
                      type="button"
                      class={"chip-remove-btn"}
                      onClick={() => removeUploadedFile(u.file.name)}
                      title={`Remove ${u.file.name}`}
                    >
                      <AiOutlineClose size={12} />
                    </button>
                  </div>
                );
              }}
            </For>
          </div>
        </Show>

        <Show when={skippedUnassignedUploads().length > 0}>
          <div class={"skipped-files-section"}>
            <button
              type="button"
              class={"skipped-toggle-btn"}
              onClick={() => setShowSkippedFiles(prev => !prev)}
              aria-expanded={showSkippedFiles()}
            >
              {showSkippedFiles() ? <AiOutlineDown size={12} /> : <AiOutlineRight size={12} />}
              <span>Skipped ({skippedUnassignedUploads().length})</span>
            </button>
            <Show when={showSkippedFiles()}>
              <div class={"unassigned-file-list skipped-file-list"}>
                <For each={skippedUnassignedUploads()}>
                  {(u) => (
                    <div class={"unassigned-file-row status-skipped-row"} title={u.file.name}>
                      <span class={"unassigned-file-name"}>{u.file.name}</span>
                      <span class={"job-file-state status-skipped"}>Skipped</span>
                      <button
                        type="button"
                        class={"chip-remove-btn"}
                        onClick={() => removeUploadedFile(u.file.name)}
                        title={`Remove ${u.file.name}`}
                      >
                        <AiOutlineClose size={12} />
                      </button>
                    </div>
                  )}
                </For>
              </div>
            </Show>
          </div>
        </Show>
      </div>
    </Show>

    <Show when={backendAvailable() && uploadedGerberFiles().length > 0}>
      <div class={"flatcam-generate-box"}>
        <button
          type={"button"}
          class={"flatcam-run-btn"}
          disabled={isGeneratingGcode()}
          onClick={generateGcodeWithFlatcam}
        >
          {isGeneratingGcode() ? (
            <>
              <LoadingIcon /> Generating G-code with FlatCAM...
            </>
          ) : (
            `Generate G-code from ${uploadedGerberFiles().length} Gerber file(s)`
          )}
        </button>
        <Show when={statusMessage()}>
          <span class={"status-message"}>{statusMessage()}</span>
        </Show>
      </div>
    </Show>

    <Show when={errorMessage()}>
      <div class={"flatcam-error-box"} role="alert">
        <div class={"error-box-header"}>
          <strong>FlatCAM Generation Error</strong>
          <button
            type="button"
            class={"error-dismiss-btn"}
            onClick={() => setErrorMessage("")}
            title={"Dismiss error"}
          >
            <AiOutlineClose size={14} />
          </button>
        </div>
        <pre class={"error-box-details"}>{errorMessage()}</pre>
      </div>
    </Show>

    <Show when={!backendAvailable() && uploadedGerberFiles().length > 0}>
      <div class={"flatcam-unavailable-box"}>
        <span>Automatic FlatCAM processing is unavailable (backend server is not running).</span>
        {props.onToggleManualFlatcam && (
          <button
            type="button"
            class={"manual-flatcam-inline-btn"}
            onClick={props.onToggleManualFlatcam}
          >
            Generate FlatCAM Commands Manually
          </button>
        )}
      </div>
    </Show>

    <div class={"result"}>
      <div class={"result-list"}>
        {Object.keys(Upload.fileMatchers).map(key => {
            const matcher = (Upload.fileMatchers as any)[key];
            const matchingUploads = uploads().filter(it => it.file.name.match(matcher));
            const singleUpload = matchingUploads[0];
            return <Row
              type={key}
              upload={singleUpload}
              uploads={matchingUploads}
              onRemove={() => removeRowCategory(key)}
              onRemoveFile={removeUploadedFile}
            />;
          }
        )}
      </div>
    </div>

    <Show when={statusMessage() && (!backendAvailable() || uploadedGerberFiles().length === 0)}>
      <div class={"import-status-banner"}>
        <span>{statusMessage()}</span>
      </div>
    </Show>

    <br />

    <div class={"actions"}>
      <Show when={props.showManualFlatcam && props.onBack}>
        <button onClick={props.onBack}>
          Back to Manual FlatCAM
        </button>
      </Show>
      <button disabled={!isAvailable()}
              onClick={props.onNext}>
        Next
      </button>
    </div>
  </div>;
};

export default ImportRoot;
