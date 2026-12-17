import { fitsReceiptLimits, receiptDocId, receiptKey } from "./receipts";

const id = (replyId: string, component: string, stepId = "") => ({ replyId, component, stepId });

describe("receiptKey", () => {
  it("keeps targets apart whose parts join to the same text", () => {
    expect(receiptKey(id("a", "b:c"))).not.toBe(receiptKey(id("a:b", "c")));
    expect(receiptKey(id("a", "b", "c"))).not.toBe(receiptKey(id("a", "b:c")));
  });
});

describe("receiptDocId", () => {
  it("gives a message the reply's -reserved and -final ids", () => {
    expect(receiptDocId(id("a1", "message"), "reserved")).toBe("a1-reserved");
    expect(receiptDocId(id("a1", "message"), "final")).toBe("a1-final");
  });

  it("joins a directive's or step's parts with colons", () => {
    expect(receiptDocId(id("a1", "d1"), "reserved")).toBe("a1:d1::reserved");
    expect(receiptDocId(id("a1", "t1", "s2"), "final")).toBe("a1:t1:s2:final");
    expect(receiptDocId(id("a1", "message", "s2"), "final")).toBe("a1:message:s2:final");
  });

  it("encodes a slash in a directive id, so the id stays one path segment", () => {
    expect(receiptDocId(id("a1", "d/1"), "final")).toBe("a1:d%2F1::final");
  });

  it("keeps apart targets that dashes or colons inside a part would otherwise join", () => {
    expect(receiptDocId(id("a", "b-c"), "final")).not.toBe(receiptDocId(id("a-b", "c"), "final"));
    expect(receiptDocId(id("a", "b:c"), "final")).not.toBe(receiptDocId(id("a:b", "c"), "final"));
  });
});

describe("fitsReceiptLimits", () => {
  it("accepts a 64-character component and a 128-character step id, and refuses one more of either", () => {
    expect(fitsReceiptLimits(id("a", "c".repeat(64), "s".repeat(128)))).toBe(true);
    expect(fitsReceiptLimits(id("a", "c".repeat(65)))).toBe(false);
    expect(fitsReceiptLimits(id("a", "c", "s".repeat(129)))).toBe(false);
  });
});
