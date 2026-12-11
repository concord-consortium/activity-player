import {
  DeliveryState, deliveryMessage, kChatDefaultView, noticeText, readChatDelivery, readChatView, readErrorCode,
  readHighlights, recoveryAction, recoveryButtonLabel, showsDeliveryCode
} from "./chat-contract";

describe("chat contract", () => {
  it("maps every delivery state to its action and button, and blocked to neither", () => {
    const cases: [DeliveryState, string | undefined, string | undefined][] = [
      ["retryable", "retry", "Try again"],
      ["unknown", "retry", "Check for a reply"],
      ["failed", "continue", "Keep going"],
      ["closed", "new_session", "Start a new chat"],
      ["blocked", undefined, undefined],
    ];
    expect(cases).toHaveLength(5);
    cases.forEach(([state, action, label]) => {
      expect(recoveryAction(state)).toBe(action);
      expect(recoveryButtonLabel(state)).toBe(label);
    });
  });

  describe("readChatDelivery", () => {
    const valid = { id: "d1", messageId: "m1", state: "unknown", code: "REQUEST_PENDING", requestId: "r1" };

    it("reads a valid delivery", () => {
      expect(readChatDelivery(valid)).toEqual(valid);
    });

    it.each(["id", "messageId", "state", "code"])("rejects a delivery missing %s", field => {
      const value: any = { ...valid };
      delete value[field];
      expect(readChatDelivery(value)).toBeUndefined();
    });

    it("rejects an unknown state and a missing value", () => {
      expect(readChatDelivery({ ...valid, state: "lost" })).toBeUndefined();
      expect(readChatDelivery(undefined)).toBeUndefined();
    });

    it("drops a non-string requestId", () => {
      expect(readChatDelivery({ ...valid, requestId: 7 })).toEqual({ id: "d1", messageId: "m1", state: "unknown", code: "REQUEST_PENDING" });
    });
  });

  describe("readHighlights", () => {
    it("skips empty, whitespace-only and non-string labels", () => {
      expect(readHighlights([{ label: "" }, { label: "   " }, { label: 4 }, null, { label: " Wind " }]))
        .toEqual([{ label: "Wind" }]);
    });

    it("keeps highlight and focus ops and drops any other", () => {
      expect(readHighlights([
        { label: "a", op: "highlight" }, { label: "b", op: "focus" }, { label: "c", op: "tour" },
      ])).toEqual([{ label: "a", op: "highlight" }, { label: "b", op: "focus" }, { label: "c" }]);
    });

    it("ignores extra fields", () => {
      expect(readHighlights([{ label: "a", interactiveId: "i1", targetId: "t1" }])).toEqual([{ label: "a" }]);
    });

    it("truncates labels at 256 characters", () => {
      const [h] = readHighlights([{ label: "x".repeat(300) }])!;
      expect(h.label).toHaveLength(256);
    });

    it("returns undefined for an all-invalid array or a non-array", () => {
      expect(readHighlights([{ label: "" }, {}])).toBeUndefined();
      expect(readHighlights("Wind")).toBeUndefined();
    });
  });

  it("reads each view and defaults a missing or unknown one to page", () => {
    expect(kChatDefaultView).toBe("page");
    expect(readChatView("page")).toBe("page");
    expect(readChatView("activity")).toBe("activity");
    expect(readChatView("sequence")).toBe("sequence");
    expect(readChatView(undefined)).toBe("page");
    expect(readChatView("offering")).toBe("page");
  });

  it("accepts well-formed error codes only", () => {
    expect(readErrorCode("PROVIDER_ERROR")).toBe("PROVIDER_ERROR");
    expect(readErrorCode("provider error")).toBeUndefined();
    expect(readErrorCode("A".repeat(64))).toBe("A".repeat(64));
    expect(readErrorCode("A".repeat(65))).toBeUndefined();
    expect(readErrorCode(42)).toBeUndefined();
  });

  it("words notices for known states, new sessions, unknown notices and resolutions", () => {
    expect(noticeText("failed", undefined)).toBe("The tutor could not complete this message.");
    expect(noticeText("blocked", undefined)).toBe("This message needed support.");
    expect(noticeText("toString", undefined)).toBe("There was a problem delivering a message.");
    expect(noticeText("new_session", undefined))
      .toBe("A new conversation has started. Earlier messages remain in this history.");
    expect(noticeText("lost", undefined)).toBe("There was a problem delivering a message.");
    expect(noticeText("unknown", "recovered")).toBe("A reply could not be confirmed. The reply was recovered.");
    expect(noticeText("failed", "continued")).toBe("The tutor could not complete this message. You chose to continue.");
    expect(noticeText("failed", "other")).toBe("There was a problem delivering a message.");
  });

  it("words each delivery state for the student", () => {
    const cases: [DeliveryState, string][] = [
      ["failed", "The tutor couldn't answer that message. You can keep going."],
      ["retryable", "The tutor is busy right now. Your message is saved."],
      ["unknown", "We're not sure the tutor got your message. Check before you send another one."],
      ["blocked", "Something went wrong with the tutor. Tell your teacher. Your messages are saved."],
      ["closed", "This chat has ended."],
    ];
    expect(cases).toHaveLength(5);
    cases.forEach(([state, text]) => {
      expect(deliveryMessage(state)).toBe(text);
      expect(deliveryMessage(state, "HTTP_429")).toBe(text);
    });
  });

  it.each([
    ["DEVELOPER_POLICY_BLOCKED", "failed", "I can't help with that message. Try asking another way."],
    ["DEVELOPER_MISUSE_COOLDOWN", "retryable", "The tutor is paused for now. Tell your teacher."],
    ["DEVELOPER_MISUSE_REVIEW_REQUIRED", "retryable", "The tutor is paused for now. Tell your teacher."],
  ] as [string, DeliveryState, string][])("words %s by its code rather than its state", (code, state, text) => {
    expect(deliveryMessage(state, code)).toBe(text);
    expect(deliveryMessage(state, code)).not.toBe(deliveryMessage(state));
  });

  it("does not take a code's line from the object prototype", () => {
    expect(deliveryMessage("failed", "toString")).toBe(deliveryMessage("failed"));
  });

  it("hides only the policy refusal's code", () => {
    expect(showsDeliveryCode("DEVELOPER_POLICY_BLOCKED")).toBe(false);
    expect(showsDeliveryCode("DEVELOPER_MISUSE_COOLDOWN")).toBe(true);
    expect(showsDeliveryCode("HTTP_429")).toBe(true);
  });
});
