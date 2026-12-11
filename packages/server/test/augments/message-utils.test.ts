import { describe, expect, it } from "vitest";
import { markSubagent } from "../../src/augments/message-utils.js";

describe("markSubagent", () => {
  describe("legacy SDK (parent_tool_use_id)", () => {
    it("marks messages with parent_tool_use_id as subagent", () => {
      const msg = {
        type: "stream_event",
        parent_tool_use_id: "tool-abc",
        event: { type: "message_start" },
      };
      const result = markSubagent(msg);
      expect(result.isSubagent).toBe(true);
      expect(result.parentToolUseId).toBe("tool-abc");
    });

    it("preserves all original fields", () => {
      const msg = {
        type: "assistant",
        uuid: "msg-1",
        parent_tool_use_id: "tool-abc",
        message: { content: "hello" },
      };
      const result = markSubagent(msg);
      expect(result.type).toBe("assistant");
      expect(result.uuid).toBe("msg-1");
      expect(result.message).toEqual({ content: "hello" });
    });
  });

  describe("SDK 0.2.76+ (agentId + isSidechain)", () => {
    it("marks messages with agentId + isSidechain as subagent", () => {
      const msg = {
        type: "stream_event",
        agentId: "a1dd713c82c78b9ed",
        isSidechain: true,
        event: { type: "message_start" },
      };
      const result = markSubagent(msg);
      expect(result.isSubagent).toBe(true);
      // New SDK does NOT set parentToolUseId
      expect(result.parentToolUseId).toBeUndefined();
    });

    it("does not mark when isSidechain is false", () => {
      const msg = {
        type: "stream_event",
        agentId: "a1dd713c82c78b9ed",
        isSidechain: false,
      };
      const result = markSubagent(msg);
      expect(result.isSubagent).toBeUndefined();
    });

    it("does not mark when agentId is null", () => {
      const msg = {
        type: "stream_event",
        agentId: null,
        isSidechain: true,
      };
      const result = markSubagent(msg);
      expect(result.isSubagent).toBeUndefined();
    });

    it("does not mark when agentId is missing", () => {
      const msg = {
        type: "stream_event",
        isSidechain: true,
      };
      const result = markSubagent(msg);
      expect(result.isSubagent).toBeUndefined();
    });
  });

  describe("non-subagent messages", () => {
    it("returns message unchanged when no subagent fields", () => {
      const msg = {
        type: "assistant",
        uuid: "msg-1",
        message: { content: "hello" },
      };
      const result = markSubagent(msg);
      expect(result.isSubagent).toBeUndefined();
      expect(result.parentToolUseId).toBeUndefined();
      expect(result).toEqual(msg);
    });

    it("returns message unchanged for main session stream events", () => {
      const msg = {
        type: "stream_event",
        event: { type: "content_block_delta" },
      };
      const result = markSubagent(msg);
      expect(result.isSubagent).toBeUndefined();
    });
  });

  describe("precedence", () => {
    it("prefers parent_tool_use_id over agentId when both present", () => {
      const msg = {
        type: "stream_event",
        parent_tool_use_id: "tool-legacy",
        agentId: "agent-new",
        isSidechain: true,
      };
      const result = markSubagent(msg);
      expect(result.isSubagent).toBe(true);
      expect(result.parentToolUseId).toBe("tool-legacy");
    });
  });

  describe("Antigravity bridged subagent tool calls in historical journals", () => {
    const parentId = "f705ac1e-a526-4bfa-a20c-18e234ebe386";
    const childId = "cca3ad2f-e64f-430d-85ce-6c99960ba276";

    it("normalizes <childConversationId>:<callId> tool messages as subagent traffic and strips the prefix", () => {
      const useMsg = markSubagent({
        type: "assistant",
        uuid: "u-1",
        session_id: parentId,
        message: {
          role: "assistant",
          content: [
            {
              type: "tool_use",
              id: `${childId}:call_12478464163624286478`,
              name: "mcp__lark__docx_v1_documentBlockChildren_create",
              input: {},
            },
          ],
        },
      });
      expect(useMsg.isSubagent).toBe(true);
      expect(useMsg.isSidechain).toBe(true);
      expect(useMsg.agentId).toBe(childId);
      expect(
        (useMsg.message as { content: Array<{ id: string }> }).content[0]?.id,
      ).toBe("call_12478464163624286478");

      const resMsg = markSubagent({
        type: "user",
        uuid: "u-2",
        session_id: parentId,
        message: {
          role: "user",
          content: [
            {
              type: "tool_result",
              tool_use_id: `${childId}:call_12478464163624286478`,
              content: "ok",
            },
          ],
        },
      });
      expect(resMsg.isSubagent).toBe(true);
      expect(resMsg.agentId).toBe(childId);
      expect(
        (resMsg.message as { content: Array<{ tool_use_id: string }> })
          .content[0]?.tool_use_id,
      ).toBe("call_12478464163624286478");
    });

    it("leaves parent session tool calls untouched", () => {
      const parentTool = {
        type: "assistant",
        uuid: "u-3",
        session_id: parentId,
        message: {
          role: "assistant",
          content: [
            {
              type: "tool_use",
              id: "call_8534084312725519225",
              name: "Bash",
              input: {},
            },
          ],
        },
      };
      expect(markSubagent(parentTool)).toBe(parentTool);
    });
  });
});
