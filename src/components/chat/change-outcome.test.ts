import { IAiActionDeclaration } from "@concord-consortium/lara-interactive-api";
import { ITutorChangeRequest } from "./chat-contract";
import { ChangeEnd, changeResult, declarationFor, detailValue, parametersFor, settingValue } from "./change-outcome";

const basis = { stateEpoch: "e1", stateCursor: "3" };
const setWind: ITutorChangeRequest = {
  directiveId: "d-set", op: "set", interactiveId: "wild", targetId: "wind-speed", value: 10,
  label: "Set the **wind speed** to 10?", basis, order: 0,
};
const doStart: ITutorChangeRequest = {
  directiveId: "d-do", op: "do", interactiveId: "wild", targetId: "start", value: null,
  label: "Start the model?", basis, order: 0,
};
const result = (outcome: any): ChangeEnd => ({ kind: "result", outcome });
const late = (report: any): ChangeEnd => ({ kind: "late", report });
const kMadeUp = /^ap-[0-9a-f-]{36}$/;

describe("changeResult", () => {
  it("applied with a confirmation is rendered and applied, with to from the after-context", () => {
    expect(changeResult(setWind, result({ status: "applied", changeId: "c-1", confirmationId: "k-1" }), 0, 10))
      .toEqual({ receipt: "rendered", event: {
        name: "setting_change", directive_id: "d-set", authorization_ref: "k-1", command_id: "c-1",
        outcome: "applied", details: { target_id: "wind-speed", requested: 10, from: 0, to: 10 },
      } });
  });

  it("declined on time is rejected, with to equal to from", () => {
    expect(changeResult(setWind, result({ status: "declined", changeId: "c-2", confirmationId: "k-2" }), 0, 10))
      .toEqual({ receipt: "rendered", event: {
        name: "setting_change", directive_id: "d-set", authorization_ref: "k-2", command_id: "c-2",
        outcome: "rejected", details: { target_id: "wind-speed", requested: 10, from: 0, to: 0 },
      } });
  });

  it("refused with a confirmation is failed", () => {
    expect(changeResult(setWind, result({ status: "refused", changeId: "c-3", confirmationId: "k-3" }), 0, 10))
      .toEqual({ receipt: "rendered", event: {
        name: "setting_change", directive_id: "d-set", authorization_ref: "k-3", command_id: "c-3",
        outcome: "failed", details: { target_id: "wind-speed", requested: 10, from: 0, to: 0 },
      } });
  });

  it("failed after Apply is failed, with to equal to from", () => {
    expect(changeResult(setWind, result({ status: "failed", changeId: "c-4", confirmationId: "k-4" }), 0, 10))
      .toEqual({ receipt: "rendered", event: {
        name: "setting_change", directive_id: "d-set", authorization_ref: "k-4", command_id: "c-4",
        outcome: "failed", details: { target_id: "wind-speed", requested: 10, from: 0, to: 0 },
      } });
  });

  it("a late declined with a confirmation is failed, not rejected", () => {
    expect(changeResult(setWind, late({ status: "declined", changeId: "c-5", confirmationId: "k-5" }), 0, 10))
      .toEqual({ receipt: "rendered", event: {
        name: "setting_change", directive_id: "d-set", authorization_ref: "k-5", command_id: "c-5",
        outcome: "failed", details: { target_id: "wind-speed", requested: 10, from: 0, to: 0 },
      } });
  });

  it("a late applied is applied", () => {
    expect(changeResult(setWind, late({ status: "applied", changeId: "c-6", confirmationId: "k-6" }), 0, 10))
      .toEqual({ receipt: "rendered", event: {
        name: "setting_change", directive_id: "d-set", authorization_ref: "k-6", command_id: "c-6",
        outcome: "applied", details: { target_id: "wind-speed", requested: 10, from: 0, to: 10 },
      } });
  });

  it.each([
    ["applied", result({ status: "applied", changeId: "c-7" })],
    ["declined", result({ status: "declined", changeId: "c-8" })],
    ["refused", result({ status: "refused", changeId: "c-9", reason: "setup panel open" })],
    ["failed", result({ status: "failed", changeId: "c-10" })],
    ["a late declined", late({ status: "declined", changeId: "c-11" })],
    ["an empty confirmationId", result({ status: "applied", changeId: "c-12", confirmationId: "" })],
  ])("%s without a confirmation is unavailable with no event", (_, end) => {
    expect(changeResult(setWind, end, 0, 10)).toEqual({ receipt: "unavailable" });
  });

  it.each([
    ["unsupported", result({ status: "unsupported" })],
    ["sendFailed", result({ status: "sendFailed" })],
    ["an undeclared refusal", result({ status: "refused", reason: "undeclared" })],
  ])("%s is unavailable with no event", (_, end) => {
    expect(changeResult(setWind, end, 0, 10)).toEqual({ receipt: "unavailable" });
  });

  it("no result is rendered and failed, with to equal to from and both ids made up", () => {
    const { receipt, event } = changeResult(setWind, { kind: "noResult" }, 0, 10);
    expect(receipt).toBe("rendered");
    expect(event).toEqual({
      name: "setting_change", directive_id: "d-set", outcome: "failed",
      authorization_ref: expect.stringMatching(kMadeUp), command_id: expect.stringMatching(kMadeUp),
      details: { target_id: "wind-speed", requested: 10, from: 0, to: 0 },
    });
    expect(event?.authorization_ref).not.toBe(event?.command_id);
  });

  it("an action's event is action_result with only target_id and requested in its details", () => {
    const { event } = changeResult(doStart, result({ status: "applied", changeId: "c-13", confirmationId: "k-13" }),
      null, null);
    expect(event?.name).toBe("action_result");
    expect(Object.keys(event?.details ?? {})).toEqual(["target_id", "requested"]);
    expect(event?.details).toEqual({ target_id: "start", requested: null });
  });

  it("a 129-character confirmationId or a missing changeId is replaced by ap- and a uuid", () => {
    const { event } = changeResult(setWind, result({ status: "declined", confirmationId: "k".repeat(129) }), 0, 0);
    expect(event?.authorization_ref).toMatch(kMadeUp);
    expect(event?.command_id).toMatch(kMadeUp);
  });

  it("keeps a 128-character confirmationId and changeId", () => {
    const id = "k".repeat(128);
    const { event } = changeResult(setWind, result({ status: "declined", changeId: id, confirmationId: id }), 0, 0);
    expect(event?.authorization_ref).toBe(id);
    expect(event?.command_id).toBe(id);
  });

  it("counts the ids in code points, keeping 128 emoji and replacing 129", () => {
    const kept = "\u{1F525}".repeat(128);
    const { event } = changeResult(setWind,
      result({ status: "declined", changeId: kept, confirmationId: kept + "\u{1F525}" }), 0, 0);
    expect(event?.command_id).toBe(kept);
    expect(event?.authorization_ref).toMatch(kMadeUp);
  });
});

describe("parametersFor", () => {
  const declared = (properties?: object): IAiActionDeclaration =>
    ({ name: "x", label: "X", parameters: { type: "object", ...(properties ? { properties } : {}) } });

  it("builds the one parameter or empty parameters", () => {
    expect(parametersFor(declared({}), null)).toEqual({});
    expect(parametersFor(declared(), null)).toEqual({});
    expect(parametersFor(declared({ zone: { type: "integer" } }), 2)).toEqual({ zone: 2 });
    expect(parametersFor(declared({ value: { type: "number" } }), 10)).toEqual({ value: 10 });
  });

  it("refuses two properties, null with one property, and a value with none", () => {
    expect(parametersFor(declared({ a: {}, b: {} }), 1)).toBeUndefined();
    expect(parametersFor(declared({ value: {} }), null)).toBeUndefined();
    expect(parametersFor(declared({}), 3)).toBeUndefined();
  });
});

describe("declarationFor", () => {
  const setting: IAiActionDeclaration = { name: "wind-speed", label: "Wind", parameters: {}, kind: "setting" };
  const command: IAiActionDeclaration = { name: "start", label: "Start", parameters: {}, kind: "command" };
  const noKind: IAiActionDeclaration = { name: "restart", label: "Restart", parameters: {} };

  it("finds a setting for set and a command for do", () => {
    expect(declarationFor([command, setting], setWind)).toBe(setting);
    expect(declarationFor([setting, command], doStart)).toBe(command);
  });

  it("finds nothing for a set naming a command, a do naming a setting, or a declaration without kind", () => {
    expect(declarationFor([command], { ...setWind, targetId: "start" })).toBeUndefined();
    expect(declarationFor([setting], { ...doStart, targetId: "wind-speed" })).toBeUndefined();
    expect(declarationFor([noKind], { ...doStart, targetId: "restart" })).toBeUndefined();
  });
});

describe("detailValue and settingValue", () => {
  it("keeps 0, false and a 64-character string", () => {
    expect(detailValue(0)).toBe(0);
    expect(detailValue(false)).toBe(false);
    expect(detailValue("s".repeat(64))).toBe("s".repeat(64));
  });

  it("counts a string in code points, keeping 64 emoji and nulling 65", () => {
    expect(detailValue("\u{1F525}".repeat(64))).toBe("\u{1F525}".repeat(64));
    expect(detailValue("\u{1F525}".repeat(65))).toBeNull();
  });

  it("nulls an object, an array, an empty string, a 65-character string, NaN and undefined", () => {
    [{}, [], "", "s".repeat(65), NaN, undefined].forEach(v => expect(detailValue(v)).toBeNull());
  });

  it("reads a setting's value from the context, or null when it holds none", () => {
    expect(settingValue({ "wind-speed": 5 }, "wind-speed")).toBe(5);
    expect(settingValue({ "wind-speed": { mph: 5 } }, "wind-speed")).toBeNull();
    expect(settingValue(undefined, "wind-speed")).toBeNull();
  });
});
