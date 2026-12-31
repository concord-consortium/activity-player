import {
  DeliveryState, deliveryMessage, kChatDefaultView, noticeText, readChatDelivery, readChatView, readErrorCode,
  kMessageComponent, readDirectives, readHighlights, recoveryAction, recoveryButtonLabel, showsDeliveryCode
} from "./chat-contract";

describe("chat contract", () => {
  it("maps every delivery state to its action and button", () => {
    const cases: [DeliveryState, string, string][] = [
      ["retryable", "retry", "Try again"],
      ["unknown", "retry", "Check for a reply"],
      ["failed", "continue", "Keep going"],
      ["closed", "new_session", "Start a new chat"],
      ["blocked", "continue", "Keep going"],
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

  describe("readDirectives", () => {
    const basis = { stateEpoch: "e1", stateCursor: "3" };
    const highlight = (order: number, extra: any = {}) => ({
      label: `Look ${order}`, op: "focus", interactiveId: "wild", targetId: `t${order}`, directiveId: `d${order}`,
      basis, order, ...extra,
    });
    const step = (extra: any = {}) =>
      ({ interactiveId: "wild", targetId: "start", text: "Press Start", advance: "button", receiptStepId: "s1", ...extra });
    const tour = (order: number, extra: any = {}) => ({ tourId: `tour${order}`, basis, order, steps: [step()], ...extra });
    const change = (order: number, extra: any = {}) => ({
      directiveId: `c${order}`, op: "set", interactiveId: "wild", targetId: "wind-speed", value: 10,
      label: " Set the **wind speed** to 10? ", basis, order, ...extra,
    });
    const orderOf = (d: any) => (d.kind === "highlight" ? d.highlight.order : d.kind === "tour" ? d.tour.order
      : d.change.order);

    it("reads a targeted highlight and a tour with every field", () => {
      expect(readDirectives({ highlights: [highlight(1)], tours: [tour(0)] })).toEqual([
        { kind: "tour", tour: { tourId: "tour0", basis, order: 0, steps: [step()] } },
        { kind: "highlight", highlight: {
          label: "Look 1", op: "focus", interactiveId: "wild", targetId: "t1", directiveId: "d1", basis, order: 1,
        } },
      ]);
    });

    it("merges highlights and tours by order, not by array position", () => {
      const read = readDirectives({ highlights: [highlight(2), highlight(1)], tours: [tour(0)] });
      expect(read.map(orderOf)).toEqual([0, 1, 2]);
      expect(read.map(d => d.kind)).toEqual(["tour", "highlight", "highlight"]);
    });

    it("keeps every directive when a dropped directive's order is skipped", () => {
      const read = readDirectives({ highlights: [highlight(2)], tours: [tour(0)] });
      expect(read.map(orderOf)).toEqual([0, 2]);
      expect(read.map(d => d.kind)).toEqual(["tour", "highlight"]);
    });

    it("skips a highlight or tour whose id is the message's own receipt component", () => {
      const read = readDirectives({
        highlights: [highlight(0, { directiveId: kMessageComponent }), highlight(1)],
        tours: [tour(2, { tourId: kMessageComponent }), tour(3)],
      });
      expect(read.map(orderOf)).toEqual([1, 3]);
    });

    it("reads nothing from a reply with no directives", () => {
      expect(readDirectives({ highlights: [{ label: "Look" }] })).toEqual([]);
      expect(readDirectives({})).toEqual([]);
      expect(readDirectives(undefined)).toEqual([]);
    });

    it("drops an op it does not know, keeping the highlight", () => {
      const read = readDirectives({ highlights: [highlight(0, { op: "zoom" })] });
      expect(read).toHaveLength(1);
      expect(read[0].kind === "highlight" && Object.keys(read[0].highlight)).not.toContain("op");
      expect(read[0]).toMatchObject({ highlight: { directiveId: "d0" } });
    });

    it.each([
      ["a missing order", { order: undefined }],
      ["a fractional order", { order: 1.5 }],
      ["a negative order", { order: -1 }],
      ["a string order", { order: "1" }],
      ["no interactive", { interactiveId: undefined }],
      ["an empty target", { targetId: "" }],
      ["no directive id", { directiveId: undefined }],
      ["no basis", { basis: undefined }],
      ["a basis without its cursor", { basis: { stateEpoch: "e1" } }],
      ["a numeric cursor", { basis: { stateEpoch: "e1", stateCursor: 3 } }],
      ["a blank label", { label: "  " }],
      ["a label over 256 characters", { label: "x".repeat(257) }],
    ])("skips a highlight with %s", (_, extra) => {
      const read = readDirectives({ highlights: [highlight(0, extra), highlight(1)] });
      expect(read.map(orderOf)).toEqual([1]);
    });

    it.each([
      ["a missing order", { order: undefined }],
      ["no tour id", { tourId: undefined }],
      ["no basis", { basis: undefined }],
      ["no steps", { steps: [] }],
      ["steps that are not an array", { steps: step() }],
      ["a step with targetAction", { steps: [step(), step({ advance: "targetAction" })] }],
      ["a step with no receipt step id", { steps: [step({ receiptStepId: undefined })] }],
      ["a step with no interactive", { steps: [step({ interactiveId: undefined })] }],
      ["a step with text over 512 characters", { steps: [step({ text: "x".repeat(513) })] }],
    ])("skips a tour with %s", (_, extra) => {
      const read = readDirectives({ tours: [tour(0, extra), tour(1)] });
      expect(read.map(orderOf)).toEqual([1]);
    });

    it("reads a tour whose step id is over 128 characters, leaving the limit to the presenter", () => {
      const longId = "s".repeat(129);
      const read = readDirectives({ tours: [tour(0, { steps: [step(), step({ receiptStepId: longId })] })] });
      expect(read).toHaveLength(1);
      expect(read[0].kind === "tour" && read[0].tour.steps[1].receiptStepId).toBe(longId);
    });

    it("reads a set and a do change request, keeping value, label and basis", () => {
      const read = readDirectives({ changeRequests: [
        change(0), change(1, { op: "do", targetId: "start", value: null }),
      ] });
      expect(read).toEqual([
        { kind: "change", change: {
          directiveId: "c0", op: "set", interactiveId: "wild", targetId: "wind-speed", value: 10,
          label: " Set the **wind speed** to 10? ", basis, order: 0,
        } },
        { kind: "change", change: {
          directiveId: "c1", op: "do", interactiveId: "wild", targetId: "start", value: null,
          label: " Set the **wind speed** to 10? ", basis, order: 1,
        } },
      ]);
    });

    it("keeps a string, a boolean and a zero value", () => {
      const read = readDirectives({ changeRequests: [
        change(0, { value: "Forest" }), change(1, { value: false }), change(2, { value: 0 }),
      ] });
      expect(read.map(d => d.kind === "change" && d.change.value)).toEqual(["Forest", false, 0]);
    });

    it("counts a change request's target id, string value and label in code points", () => {
      const wide = (n: number) => "\u{1F525}".repeat(n);
      const read = readDirectives({ changeRequests: [
        change(0, { targetId: wide(64), value: wide(64), label: wide(256) }),
        change(1, { targetId: wide(65) }), change(2, { value: wide(65) }), change(3, { label: wide(257) }),
      ] });
      expect(read).toHaveLength(1);
      expect(read[0].kind === "change" && [read[0].change.targetId, read[0].change.value, read[0].change.label])
        .toEqual([wide(64), wide(64), wide(256)]);
    });

    it("orders a change request between highlights and tours by order", () => {
      const read = readDirectives({ highlights: [highlight(0)], tours: [tour(2)], changeRequests: [change(1)] });
      expect(read.map(d => d.kind)).toEqual(["highlight", "change", "tour"]);
    });

    it.each([
      ["a set with a null value", { value: null }],
      ["a do with an object value", { op: "do", value: { zone: 1 } }],
      ["a do with a boolean value", { op: "do", value: true }],
      ["a numeric target id", { targetId: 5 }],
      ["a missing value", { value: undefined }],
      ["an empty string value", { value: "" }],
      ["a 65-character string value", { value: "v".repeat(65) }],
      ["a NaN value", { value: NaN }],
      ["a 65-character target id", { targetId: "t".repeat(65) }],
      ["an empty target id", { targetId: "" }],
      ["an op of highlight", { op: "highlight" }],
      ["a directive id of message", { directiveId: kMessageComponent }],
      ["a 129-character directive id", { directiveId: "d".repeat(129) }],
      ["no interactive", { interactiveId: undefined }],
      ["no basis", { basis: undefined }],
      ["a blank label", { label: "  " }],
      ["a label over 256 characters", { label: "x".repeat(257) }],
      ["a missing order", { order: undefined }],
    ])("skips a change request with %s", (_, extra) => {
      const entry: any = change(0, extra);
      if ("value" in extra && extra.value === undefined) delete entry.value;
      const read = readDirectives({ changeRequests: [entry, change(1)] });
      expect(read.map(orderOf)).toEqual([1]);
    });

    it("reads no change requests from a doc without the field or with a non-list", () => {
      expect(readDirectives({ highlights: [highlight(0)] }).map(d => d.kind)).toEqual(["highlight"]);
      expect(readDirectives({ changeRequests: change(0) })).toEqual([]);
    });

    it("accepts a 64-character target id and string value", () => {
      const read = readDirectives({ changeRequests: [change(0, { targetId: "t".repeat(64), value: "v".repeat(64) })] });
      expect(read).toHaveLength(1);
      expect(read[0]).toMatchObject({ change: { targetId: "t".repeat(64), value: "v".repeat(64) } });
    });

    it("accepts a label of 256 characters and step text of 512", () => {
      const read = readDirectives({
        highlights: [highlight(0, { label: "x".repeat(256) })], tours: [tour(1, { steps: [step({ text: "y".repeat(512) })] })],
      });
      expect(read.map(orderOf)).toEqual([0, 1]);
    });
  });
});
