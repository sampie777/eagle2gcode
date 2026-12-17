import { serve } from "bun";
import { existsSync, promises as fs } from "fs";
import * as path from "path";
import { env, logEnv } from "./env";
import { createFlatcamJob, getJobOutput, getJobSnapshot, subscribeToJob } from "./jobs";

logEnv();

const MIME_TYPES: Record<string, string> = {
  ".html": "text/html",
  ".js": "application/javascript",
  ".css": "text/css",
  ".json": "application/json",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
};

const jsonResponse = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });

interface WsData {
  jobId: string;
  unsubscribe?: () => void;
}

const handleFetch = async (req: Request, bunServer: any): Promise<Response | undefined> => {
  const url = new URL(req.url);

  // Health check endpoint
  if (url.pathname === "/api/health") {
    return jsonResponse({ status: "ok", time: new Date().toISOString() });
  }

  // WebSocket status stream: /api/flatcam/jobs/:id/ws
  const wsMatch = url.pathname.match(/^\/api\/flatcam\/jobs\/([^/]+)\/ws$/);
  if (wsMatch) {
    const jobId = decodeURIComponent(wsMatch[1]);
    if (!getJobSnapshot(jobId)) {
      return jsonResponse({ error: "Job not found" }, 404);
    }
    if (bunServer.upgrade(req, { data: { jobId } })) {
      return undefined;
    }
    return jsonResponse({ error: "WebSocket upgrade failed" }, 400);
  }

  // Single output retrieval: /api/flatcam/jobs/:id/outputs/:name
  const outputMatch = url.pathname.match(/^\/api\/flatcam\/jobs\/([^/]+)\/outputs\/([^/]+)$/);
  if (outputMatch && req.method === "GET") {
    const jobId = decodeURIComponent(outputMatch[1]);
    const outputName = decodeURIComponent(outputMatch[2]);
    const output = getJobOutput(jobId, outputName);
    if (!output) {
      return jsonResponse({ error: "Output not found" }, 404);
    }
    return jsonResponse(output);
  }

  // Job status endpoint: /api/flatcam/jobs/:id
  const jobMatch = url.pathname.match(/^\/api\/flatcam\/jobs\/([^/]+)$/);
  if (jobMatch && req.method === "GET") {
    const jobId = decodeURIComponent(jobMatch[1]);
    const includeOutputs = url.searchParams.get("includeOutputs") === "true" || url.searchParams.get("includeOutputs") === "1";
    const snapshot = getJobSnapshot(jobId, includeOutputs);
    if (!snapshot) {
      return jsonResponse({ error: "Job not found" }, 404);
    }
    return jsonResponse(snapshot);
  }

  // Async FlatCAM generation endpoint
  if (url.pathname === "/api/flatcam/generate" && req.method === "POST") {
    try {
      const contentType = req.headers.get("content-type") || "";
      let files: { filename: string; content: string }[] = [];
      let cadType: "eagle" | "altium" | undefined;
      let diaWidth = 0.20188;
      let pcbName: string | undefined;
      let customScript: string | undefined;

      if (contentType.includes("application/json")) {
        const body = await req.json();
        files = body.files ?? [];
        cadType = body.cadType;
        diaWidth = body.diaWidth ?? 0.20188;
        pcbName = body.pcbName;
        customScript = body.customScript;
      } else if (contentType.includes("multipart/form-data")) {
        const formData = await req.formData();
        cadType = (formData.get("cadType") as "eagle" | "altium" | null) ?? undefined;
        diaWidth = parseFloat((formData.get("diaWidth") as string) || "0.20188");
        pcbName = (formData.get("pcbName") as string) || undefined;
        customScript = (formData.get("customScript") as string) || undefined;

        formData.forEach((val) => {
          if (val instanceof File) {
            files.push({ filename: val.name, content: "" });
          }
        });

        // Read content for each uploaded file
        for (const f of files) {
          const fileObj = formData.get(f.filename) || Array.from(formData.values()).find(v => v instanceof File && v.name === f.filename);
          if (fileObj instanceof File) {
            f.content = await fileObj.text();
          }
        }
      } else {
        return jsonResponse({ error: "Unsupported Content-Type" }, 400);
      }

      if (files.length === 0) {
        return jsonResponse({ error: "No files uploaded" }, 400);
      }

      console.info(
        `[Upload] ${files.length} file(s): ${files.map((f) => `${f.filename} (${f.content.length} bytes)`).join(", ")}`
      );

      const created = createFlatcamJob({
        files,
        cadType,
        diaWidth,
        pcbName,
        customScript,
      });

      if (!created.ok) {
        console.error(`FlatCAM job rejected: ${created.error}`);
        return jsonResponse(
          {
            success: false,
            error: created.error,
            unmatchedFiles: created.unmatchedFiles,
          },
          created.status
        );
      }

      console.info(
        `[Job ${created.snapshot.jobId.slice(0, 8)}] G-code generation started (cadType=${cadType ?? "auto"}, diaWidth=${diaWidth}${pcbName ? `, pcbName=${pcbName}` : ""})`
      );

      return jsonResponse(created.snapshot, 202);
    } catch (err: any) {
      console.error("Unexpected error in /api/flatcam/generate:", err);
      return jsonResponse({ error: err.message || String(err) }, 500);
    }
  }

  // Static file serving (SPA support)
  if (req.method === "GET" || req.method === "HEAD") {
    let filePath = path.join(env.DIST_DIR, url.pathname === "/" ? "index.html" : url.pathname);

    if (!existsSync(filePath) || (await fs.stat(filePath)).isDirectory()) {
      filePath = path.join(env.DIST_DIR, "index.html");
    }

    if (existsSync(filePath)) {
      const fileContent = await fs.readFile(filePath);
      const ext = path.extname(filePath).toLowerCase();
      const mime = MIME_TYPES[ext] || "application/octet-stream";

      return new Response(fileContent, {
        headers: {
          "Content-Type": mime,
          "Cache-Control": ext === ".html" ? "no-cache" : "public, max-age=31536000, immutable",
        },
      });
    }
  }

  return new Response("Not Found", { status: 404 });
};

export const server = serve<WsData>({
  port: env.PORT,
  idleTimeout: 255,
  async fetch(req, bunServer) {
    const startMs = Date.now();
    const url = new URL(req.url);
    const response = await handleFetch(req, bunServer);
    const durationMs = Date.now() - startMs;
    const status = response ? response.status : 101;
    console.info(`[HTTP] ${req.method} ${url.pathname}${url.search} -> ${status} (${durationMs}ms)`);
    return response;
  },
  websocket: {
    open(ws) {
      const { jobId } = ws.data;
      const initial = getJobSnapshot(jobId);
      if (!initial) {
        ws.close(1008, "Job not found");
        return;
      }
      ws.send(JSON.stringify(initial));
      if (initial.status === "completed" || initial.status === "failed") {
        ws.close(1000, "Job finished");
        return;
      }
      const unsubscribe = subscribeToJob(jobId, (snapshot) => {
        ws.send(JSON.stringify(snapshot));
        if (snapshot.status === "completed" || snapshot.status === "failed") {
          ws.close(1000, "Job finished");
        }
      });
      if (unsubscribe) {
        ws.data.unsubscribe = unsubscribe;
      }
    },
    message() {
      // Server-push status stream; client messages are ignored
    },
    close(ws) {
      ws.data.unsubscribe?.();
    },
  },
});

console.log(`Server started on port ${env.PORT}, serving dist from ${env.DIST_DIR}`);
