import { execFile } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { ToolRegistration } from "@earendil-works/pi-durable";
import { type ExecutionEnv, ok } from "@earendil-works/pi-durable/env";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AttachmentService } from "../src/attachments/service.ts";
import { initializeDatabase } from "../src/db/schema.ts";
import type { WorkspaceManager } from "../src/exec/workspaces.ts";
import { LibraryService } from "../src/library/service.ts";
import { createMediaExtension } from "../src/media/video-tools.ts";
import { NodeMediaWorker } from "../src/node/ffmpeg.ts";
import { FolderFileObjectStore } from "../src/node/folder-object-store.ts";
import { openSqliteDb } from "../src/node/sqlite-db.ts";
import { FolderUploadSpool } from "../src/node/upload-spool.ts";
import { extractAudioMarkers } from "../src/pi/audio-input.ts";
import { ToolCatalog } from "../src/pi/policy-ext.ts";
import { ObjectRegistry } from "../src/storage/registry.ts";
import { EventLog } from "../src/store/events.ts";
import { AppStore } from "../src/store/store.ts";
import type { Clock } from "../src/util/clock.ts";

const execFileAsync = promisify(execFile);

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "rei-video-read-test-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

async function hasFfmpeg(): Promise<boolean> {
  try {
    await execFileAsync("ffmpeg", ["-version"]);
    await execFileAsync("ffprobe", ["-version"]);
    return true;
  } catch {
    return false;
  }
}

async function createSampleVideo(outPath: string): Promise<void> {
  await execFileAsync("ffmpeg", [
    "-nostdin",
    "-hide_banner",
    "-loglevel",
    "error",
    "-f",
    "lavfi",
    "-i",
    "color=c=blue:s=320x240:d=2.5:r=10",
    "-f",
    "lavfi",
    "-i",
    "sine=frequency=440:sample_rate=16000:duration=2.5",
    "-c:v",
    "mpeg4",
    "-c:a",
    "aac",
    "-y",
    outPath,
  ]);
}

function setupEnv(opts: { supportsAudio?: boolean; workspaces?: WorkspaceManager } = {}) {
  const db = openSqliteDb(join(dir, "rei.sqlite"));
  initializeDatabase(db);
  const clock: Clock = { now: () => 1_700_000_000_000 };
  const store = new AppStore(db, clock, new EventLog(clock));
  const { agent, session } = store.seedDefaultAgent();
  const treeId = store.sessions.getSessionRow(session.id)!.tree_id;
  const objects = new FolderFileObjectStore(join(dir, "objects"));
  const registry = new ObjectRegistry(db, clock);
  const spool = new FolderUploadSpool(join(dir, "upload-spool"));
  const attachments = new AttachmentService(store, objects, registry, opts.workspaces, spool);
  const library = new LibraryService(store, attachments);
  attachments.library = library;
  const catalog = new ToolCatalog();
  const media = new NodeMediaWorker({ spoolDir: join(dir, "media-spool") });

  const ext = createMediaExtension({
    treeId,
    attachments,
    catalog,
    media,
    ...(opts.workspaces ? { workspaces: opts.workspaces } : {}),
    supportsAudioInput: () => opts.supportsAudio ?? true,
    currentModel: async () => ({ provider: "openai", modelId: "gpt-6.3-astra" }),
  });
  const tool = ext.tools![0]! as ToolRegistration;

  // Bind conversationId to the session in DB so store.sessionByConversation resolves it.
  const convId = `conv_${session.id}`;
  store.setConversation(session.id, convId);

  const runTool = async (args: Record<string, unknown>, conversationId = convId) => {
    const res = await tool.execute(
      args as never,
      {
        conversationId,
        taskId: "task_1",
        callId: "call_1",
        memo: async () => undefined,
      } as never,
      BACKGROUND_CONTEXT,
    );
    return {
      isError: res.isError,
      output: (res.output ?? []) as { type: string; text?: string }[],
    };
  };

  return { db, store, agent, session, treeId, attachments, library, media, runTool };
}

describe("video_read tool", () => {
  it("enforces source selector validation, cross-session attachment isolation, and capability gates", async () => {
    const { db, store, agent, session, attachments, library, media, runTool } = setupEnv();
    const other = store.createSession(agent.id).session;
    const otherAtt = await attachments.upload(
      other.id,
      new File([new Uint8Array([1, 2, 3])], "secret.mp4", { type: "video/mp4" }),
    );

    const noSource = await runTool({ action: "metadata" });
    expect(noSource.isError).toBe(true);
    expect((noSource.output[0] as { text: string }).text).toContain("Provide exactly one");

    const twoSources = await runTool({ action: "metadata", attachmentId: otherAtt.id, path: "a.mp4" });
    expect(twoSources.isError).toBe(true);

    const crossSession = await runTool({ action: "metadata", attachmentId: otherAtt.id });
    expect(crossSession.isError).toBe(true);
    expect((crossSession.output[0] as { text: string }).text).toContain("not available in this chat");

    store.agents.updateAgentSettings(agent.id, { capabilities: { library: "off", sandbox: false } });
    const libFile = await attachments.upload(
      session.id,
      new File([new Uint8Array([1, 2, 3])], "lib.mp4", { type: "video/mp4" }),
    );
    expect(library.row(libFile.fileId!)).toBeTruthy();

    const libDenied = await runTool({ action: "metadata", fileId: libFile.fileId });
    expect(libDenied.isError).toBe(true);
    expect((libDenied.output[0] as { text: string }).text).toContain("Library access is disabled");

    const pathDenied = await runTool({ action: "metadata", path: "clip.mp4" });
    expect(pathDenied.isError).toBe(true);
    expect((pathDenied.output[0] as { text: string }).text).toContain("Sandbox");

    await media.dispose();
    db.close();
  });

  it("inspects metadata, extracts frames and hidden audio slice with audio marker, and omits audio on non-audio models", async () => {
    if (!(await hasFfmpeg())) return;
    const sample = join(dir, "sample.mp4");
    await createSampleVideo(sample);
    const bytes = readFileSync(sample);

    // 1) Audio-capable active model: returns frames + hidden non-promoted audio slice + authorized marker.
    {
      const { db, session, attachments, media, runTool } = setupEnv({ supportsAudio: true });
      const att = await attachments.upload(session.id, new File([bytes], "sample.mp4", { type: "video/mp4" }));

      const metaRes = await runTool({ action: "metadata", attachmentId: att.id });
      expect(metaRes.isError).toBeFalsy();
      const meta = JSON.parse((metaRes.output[0] as { text: string }).text) as {
        hasVideo: boolean;
        hasAudio: boolean;
        width: number;
      };
      expect(meta.hasVideo).toBe(true);
      expect(meta.hasAudio).toBe(true);
      expect(meta.width).toBe(320);

      const readRes = await runTool({
        action: "read",
        attachmentId: att.id,
        startSeconds: 0.5,
        endSeconds: 2.0,
        modalities: ["frames", "audio"],
        frames: { fps: 1, maxFrames: 4 },
      });
      expect(readRes.isError).toBeFalsy();
      const text = (readRes.output[0] as { text: string }).text;
      expect(text).toContain("Frame 1 at 0.50s");
      const images = readRes.output.filter((item: { type: string }) => item.type === "image");
      expect(images.length).toBeGreaterThanOrEqual(1);
      const markers = extractAudioMarkers(text);
      expect(markers).toHaveLength(1);
      const sliceRow = attachments.row(markers[0]!.id)!;
      expect(sliceRow.file_id).toBeNull(); // non-promoted: stays out of user Library
      expect(attachments.hasSessionRef(session.id, sliceRow.id)).toBe(true);

      await media.dispose();
      db.close();
    }

    // 2) Non-audio active model: returns frames and clearly explains audio omission.
    {
      const { db, session, attachments, media, runTool } = setupEnv({ supportsAudio: false });
      const att = await attachments.upload(session.id, new File([bytes], "sample.mp4", { type: "video/mp4" }));
      const readRes = await runTool({
        action: "read",
        attachmentId: att.id,
        startSeconds: 0,
        endSeconds: 1.5,
        modalities: ["frames", "audio"],
      });
      expect(readRes.isError).toBeFalsy();
      const text = (readRes.output[0] as { text: string }).text;
      expect(text).toContain("does not have audio input enabled");
      expect(extractAudioMarkers(text)).toHaveLength(0);
      expect(readRes.output.some((item: { type: string }) => item.type === "image")).toBe(true);

      await media.dispose();
      db.close();
    }
  });

  it("runs ffprobe and ffmpeg inside sandbox ExecutionEnv for workspace path sources", async () => {
    if (!(await hasFfmpeg())) return;
    const workspaceRoot = join(dir, "workspace");
    const scratchRoot = join(dir, "scratch");
    mkdtempSync(join(dir, "ws-"));
    const { mkdirSync, readdirSync, rmSync: rmSyncFs, writeFileSync } = await import("node:fs");
    mkdirSync(workspaceRoot, { recursive: true });
    mkdirSync(scratchRoot, { recursive: true });
    const sample = join(workspaceRoot, "demo.mp4");
    await createSampleVideo(sample);

    const timeouts: number[] = [];
    const mockEnv = {
      id: "mock",
      cwd: workspaceRoot,
      canonicalPath: async (p: string) => ok(p.startsWith("/") ? p : join(workspaceRoot, p)),
      fileInfo: async (p: string) =>
        ok({ name: "demo.mp4", path: p, kind: "file", size: readFileSync(p).byteLength, mtimeMs: 1 }),
      createTempDir: async (prefix = "tmp-") => {
        const created = mkdtempSync(join(scratchRoot, prefix));
        return ok(created);
      },
      exec: async (
        cmd: string | readonly string[],
        opts:
          | { timeout?: number; onOutput?: (t: string, ctx: unknown, i: { stream: "stdout" | "stderr" }) => void }
          | undefined,
        ctx: unknown,
      ) => {
        if (typeof opts?.timeout === "number") timeouts.push(opts.timeout);
        const argv = Array.isArray(cmd) ? (cmd as string[]) : [String(cmd)];
        const { stdout, stderr } = await execFileAsync(argv[0]!, argv.slice(1));
        if (stdout) opts?.onOutput?.(stdout, ctx, { stream: "stdout" });
        if (stderr) opts?.onOutput?.(stderr, ctx, { stream: "stderr" });
        return ok({ exitCode: 0 });
      },
      listDir: async (p: string) => {
        const entries = readdirSync(p).map((name) => ({
          name,
          path: join(p, name),
          kind: "file" as const,
          size: 1,
          mtimeMs: 1,
        }));
        return ok(entries);
      },
      readBinaryFile: async (p: string) => ok(new Uint8Array(readFileSync(p))),
      remove: async (p: string) => {
        rmSyncFs(p, { recursive: true, force: true });
        return ok(undefined);
      },
    } as unknown as ExecutionEnv;

    const fakeWorkspaces = {
      available: () => true,
      forTree: () => ({
        kind: "sandbox" as const,
        cwd: () => workspaceRoot,
        env: () => mockEnv,
        ready: async () => {},
        reset: () => {},
        scratch: async () => scratchRoot,
      }),
    } as unknown as WorkspaceManager;

    const { db, media, runTool } = setupEnv({ supportsAudio: true, workspaces: fakeWorkspaces });

    // Reject path traversal outside workspace
    const outsidePath = join(dir, "outside.mp4");
    writeFileSync(outsidePath, new Uint8Array([0]));
    const traversal = await runTool({ action: "metadata", path: outsidePath });
    expect(traversal.isError).toBe(true);
    expect((traversal.output[0] as { text: string }).text).toContain("inside the workspace");

    const meta = await runTool({ action: "metadata", path: "demo.mp4" });
    expect(meta.isError).toBeFalsy();
    const read = await runTool({
      action: "read",
      path: "demo.mp4",
      startSeconds: 0.2,
      endSeconds: 1.5,
      modalities: ["frames", "audio"],
    });
    expect(read.isError).toBeFalsy();
    expect(read.output.some((item: { type: string }) => item.type === "image")).toBe(true);
    expect(extractAudioMarkers((read.output[0] as { text: string }).text)).toHaveLength(1);
    expect(timeouts).toEqual([15, 15, 30, 30]);

    await media.dispose();
    db.close();
  });

  it("labels the chat before it reads a workspace file: private for a device folder, the agent's labels for the sandbox", async () => {
    for (const [kind, expected] of [
      ["device", ["private"]],
      ["sandbox", ["external"]],
    ] as const) {
      const root = mkdtempSync(join(dir, `${kind}-`));
      writeFileSync(join(root, "clip.mp4"), new Uint8Array([0]));
      const env = {
        canonicalPath: async (p: string) => ok(p),
        fileInfo: async () => ok({ size: 1 }),
        // What the file holds does not matter here: the labels are added before it is opened.
        exec: async () => ok({ exitCode: 1 }),
      } as unknown as ExecutionEnv;
      const { db, store, agent, media, session, runTool } = setupEnv({
        workspaces: {
          available: () => true,
          forTree: () => ({
            kind,
            cwd: () => root,
            env: () => env,
            ready: async () => {},
            reset: () => {},
            scratch: async () => root,
          }),
        } as unknown as WorkspaceManager,
      });
      const other = store.createSession(agent.id).session;
      store.sessions.addTaint(other.id, ["external"]);
      await runTool({ action: "metadata", path: "clip.mp4" });
      expect(JSON.parse(store.sessions.getSessionRow(session.id)!.taint)).toEqual(expected);
      await media.dispose();
      db.close();
      rmSync(join(dir, "rei.sqlite"), { force: true });
    }
  });
});
