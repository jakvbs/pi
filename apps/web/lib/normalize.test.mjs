import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const {
  backgroundTaskMessageSummary,
  normalizeStreamingToolCalls,
  normalizeToolCalls,
} = await jiti.import("./normalize.ts");

function assistant(block) {
  return {
    role: "assistant",
    provider: "anthropic",
    model: "claude-test",
    content: [block],
  };
}

test("keeps SDK scratch input only for an in-flight snapshot", () => {
  const message = assistant({
    type: "toolCall",
    id: "call-1",
    name: "write",
    arguments: { path: "/tmp/file" },
    partialJson: '{"path":"/tmp/file","content":"hel',
  });

  assert.deepEqual(normalizeStreamingToolCalls(message).content[0], {
    type: "toolCall",
    toolCallId: "call-1",
    toolName: "write",
    input: { path: "/tmp/file" },
    rawInput: '{"path":"/tmp/file","content":"hel',
  });
  assert.deepEqual(normalizeToolCalls(message).content[0], {
    type: "toolCall",
    toolCallId: "call-1",
    toolName: "write",
    input: { path: "/tmp/file" },
  });
});

test("removes a client raw buffer when normalizing a completed message", () => {
  const message = assistant({
    type: "toolCall",
    toolCallId: "call-2",
    toolName: "write",
    input: { path: "/tmp/file", content: "complete" },
    rawInput: "temporary",
  });

  assert.equal(Object.hasOwn(normalizeToolCalls(message).content[0], "rawInput"), false);
});

test("a background_task message's details read as the ended task, from any pi version's file", () => {
  assert.deepEqual(backgroundTaskMessageSummary({
    id: "bg-2", command: "npm test", cwd: "/repo", startedAt: 1, lastOutputAt: 2, status: "failed",
    exitCode: 1, wallTimeSeconds: 12.3, outputTail: "1 failing",
  }), { id: "bg-2", command: "npm test", status: "failed", exitCode: 1, wallTimeSeconds: 12.3 });
  // Ended without an exit code (the total time limit) and without a recorded wall time.
  assert.deepEqual(
    backgroundTaskMessageSummary({ id: "bg-3", command: "sleep 9999", status: "failed", exitCode: null }),
    { id: "bg-3", command: "sleep 9999", status: "failed", exitCode: null, wallTimeSeconds: null },
  );
  for (const details of [undefined, null, "bg-1", { id: "bg-1" }, { id: 1, command: "x", status: "completed" }]) {
    assert.equal(backgroundTaskMessageSummary(details), null);
  }
});
