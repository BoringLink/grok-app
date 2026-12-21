import { describe, expect, it } from "vitest";
import { normalizeToolStepStatus } from "./toolStepStatus";

describe("normalizeToolStepStatus", () => {
  it("treats in-flight statuses as running", () => {
    expect(normalizeToolStepStatus("in_progress")).toBe("running");
    expect(normalizeToolStepStatus("pending")).toBe("running");
    expect(normalizeToolStepStatus("")).toBe("running");
    expect(normalizeToolStepStatus(undefined, true)).toBe("running");
    expect(normalizeToolStepStatus("completed", true)).toBe("running");
  });

  it("maps terminal statuses", () => {
    expect(normalizeToolStepStatus("completed")).toBe("completed");
    expect(normalizeToolStepStatus("Done")).toBe("completed");
    expect(normalizeToolStepStatus("failed")).toBe("failed");
    expect(normalizeToolStepStatus("error")).toBe("failed");
    expect(normalizeToolStepStatus("rejected")).toBe("failed");
    expect(normalizeToolStepStatus("cancelled")).toBe("cancelled");
    expect(normalizeToolStepStatus("canceled")).toBe("cancelled");
  });

  it("shows unknown terminal labels as completed", () => {
    expect(normalizeToolStepStatus("archived")).toBe("completed");
  });
});
