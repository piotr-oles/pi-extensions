import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { makeDone, mockSession } from "../../test-helpers.js";
import { PersistedSubagent } from "./persisted-subagent.js";

describe("PersistedSubagent", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  function createSessionFile(name = "subagent.jsonl"): string {
    const dir = mkdtempSync(join(tmpdir(), "pi-subagents-persisted-"));
    tempDirs.push(dir);
    const file = join(dir, name);
    writeFileSync(file, '{"type":"session","version":3,"id":"s1","cwd":"/tmp"}\n');
    return file;
  }

  it("exposes persisted status and metadata from entry", () => {
    const entry = { ...makeDone({ id: "7" }).toEntry(), sessionFile: "/tmp/s7.jsonl" };
    const persisted = new PersistedSubagent(entry);

    expect(persisted.status).toBe("persisted");
    expect(persisted.id).toBe("7");
    expect(persisted.name).toBe(entry.config.template.name);
    expect(persisted.sessionFile).toBe("/tmp/s7.jsonl");
    expect(persisted.toEntry()).toBe(entry);
  });

  it("opens session and returns a QueuedSubagent on followUp", async () => {
    const sessionFile = createSessionFile();
    const entry = { ...makeDone({ id: "3" }).toEntry(), sessionFile };
    const persisted = new PersistedSubagent(entry);
    const openSession = vi.fn().mockResolvedValue(mockSession);

    const queued = await persisted.followUp({
      prompt: "next prompt",
      description: "Next task",
      openSession,
    });

    expect(openSession).toHaveBeenCalledWith(sessionFile, entry.config);
    expect(queued.status).toBe("queued");
    expect(queued.id).toBe("3");
    expect(queued.prompt).toBe("next prompt");
    expect(queued.description).toBe("Next task");
    expect(queued.config).toBe(entry.config);
    expect(queued.session).toBe(mockSession);
  });

  it("throws without calling openSession when sessionFile is missing on disk", async () => {
    const missingFile = join(tmpdir(), "pi-subagents-persisted-missing.jsonl");
    const entry = { ...makeDone({ id: "4" }).toEntry(), sessionFile: missingFile };
    const persisted = new PersistedSubagent(entry);
    const openSession = vi.fn().mockResolvedValue(mockSession);

    await expect(
      persisted.followUp({
        prompt: "next",
        description: "Next",
        openSession,
      }),
    ).rejects.toThrow(`Cannot resume subagent with id 4: session file not found (${missingFile}).`);
    expect(openSession).not.toHaveBeenCalled();
  });

  it("throws without calling openSession when sessionFile is undefined", async () => {
    const entry = { ...makeDone({ id: "5" }).toEntry(), sessionFile: undefined };
    const persisted = new PersistedSubagent(entry);
    const openSession = vi.fn().mockResolvedValue(mockSession);

    await expect(
      persisted.followUp({
        prompt: "next",
        description: "Next",
        openSession,
      }),
    ).rejects.toThrow("Cannot resume subagent with id 5: session file not found (none).");
    expect(openSession).not.toHaveBeenCalled();
  });
});
