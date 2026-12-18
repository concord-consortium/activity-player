import {
  answerFieldsOf, ChatAnswerDoc, ChatAnswerSink, hasAudioAttachment, kAnswerTextMax, kAudioNoText, kDrawingNoText,
  prepareAnswerForward,
  registerChatAnswerSink, unregisterChatAnswerSink,
} from "./chat-answer-forwarder";
import { clearAnswerSavesForTests, saveAndSettle } from "../interactive-host/answer-saves";
import { IExportableAnswerMetadata } from "../../types";

const base = { question_id: "managed_interactive_1", question_type: "q", id: "answer-1", submitted: null, report_state: "{}" };
const openResponse = (answer: string): IExportableAnswerMetadata =>
  ({ ...base, type: "open_response_answer", answer, answer_text: answer });
const imageQuestion = (text: string, image_url: string): IExportableAnswerMetadata =>
  ({ ...base, type: "image_question_answer", answer: { text, image_url } });
const multipleChoice = (choice_ids: string[], answer_text?: string): IExportableAnswerMetadata =>
  ({ ...base, type: "multiple_choice_answer", answer: { choice_ids }, answer_text });
const interactiveState: IExportableAnswerMetadata = { ...base, type: "interactive_state", answer: "{\"wind\":3}" };

const authoredChoices = {
  choices: [
    { id: 1, content: "A", correct: true },
    { id: 2, content: "B", correct: false },
    { id: 3, content: "C", correct: false },
  ],
};

describe("answerFieldsOf", () => {
  it("reads malformed choice ids and image text as no answer, or the drawing line, without throwing", () => {
    expect(answerFieldsOf(multipleChoice("1" as unknown as string[]), authoredChoices))
      .toEqual({ cleared: true });
    expect(answerFieldsOf(imageQuestion(5 as unknown as string, "u"), {}))
      .toEqual({ answerText: kDrawingNoText, cleared: false });
  });

  it("writes an open response's text", () => {
    expect(answerFieldsOf(openResponse("Plants need light"), {})).toEqual({ answerText: "Plants need light", cleared: false });
  });

  it("writes an image question's text", () => {
    expect(answerFieldsOf(imageQuestion("A tall tree", "https://img/1.png"), {}))
      .toEqual({ answerText: "A tall tree", cleared: false });
  });

  it("writes a drawing with no text as a drawing, not as cleared", () => {
    expect(answerFieldsOf(imageQuestion("", "https://img/1.png"), {})).toEqual({ answerText: kDrawingNoText, cleared: false });
    expect(kDrawingNoText).toBe("(drawing, no text)");
  });

  it("writes the chosen choices' authored text, never answer_text's correctness marks", () => {
    const fields = answerFieldsOf(multipleChoice(["1", "2"], "(correct) A, B"), authoredChoices);
    expect(fields).toEqual({ answerText: "A, B", cleared: false });
    expect(JSON.stringify(fields)).not.toContain("correct");
  });

  it("keeps the order of choice_ids, not the authored order", () => {
    expect(answerFieldsOf(multipleChoice(["3", "1"]), authoredChoices)).toEqual({ answerText: "C, A", cleared: false });
  });

  it("skips a choice id the authored choices do not have", () => {
    expect(answerFieldsOf(multipleChoice(["9", "2"]), authoredChoices)).toEqual({ answerText: "B", cleared: false });
  });

  it("writes an emptied answer as cleared, with no text", () => {
    const emptied = [openResponse(""), imageQuestion("", ""), multipleChoice([], "")];
    expect(emptied.map(answer => answerFieldsOf(answer, authoredChoices)))
      .toEqual([{ cleared: true }, { cleared: true }, { cleared: true }]);
  });

  it("cuts a text over 16,384 characters to 16,384", () => {
    expect(kAnswerTextMax).toBe(16384);
    const fields = answerFieldsOf(openResponse("x".repeat(16385)), {});
    expect(fields).toEqual({ answerText: "x".repeat(16384), cleared: false });
  });

  it("writes an open response with a recording and no text as audio, and its text when it has some", () => {
    expect(answerFieldsOf(openResponse(""), {}, true)).toEqual({ answerText: kAudioNoText, cleared: false });
    expect(answerFieldsOf(openResponse("Spoken and typed"), {}, true)).toEqual({ answerText: "Spoken and typed", cleared: false });
  });

  it("writes a recording on an open response that has saved no state as audio, and nothing without one", () => {
    const recorded = { ...interactiveState, question_type: "open_response" };
    expect(answerFieldsOf(recorded, {}, true)).toEqual({ answerText: kAudioNoText, cleared: false });
    expect(answerFieldsOf(recorded, {}, false)).toBeUndefined();
    expect(answerFieldsOf(interactiveState, {}, true)).toBeUndefined();
  });

  it("writes nothing for an interactive's state", () => {
    expect(answerFieldsOf(interactiveState, {})).toBeUndefined();
  });
});

describe("hasAudioAttachment", () => {
  it("is true only for an attachment with an audio content type", () => {
    expect(hasAudioAttachment({})).toBe(false);
    expect(hasAudioAttachment({ attachments: { a: { contentType: "image/png" } } })).toBe(false);
    expect(hasAudioAttachment({ attachments: { a: { contentType: "image/png" }, b: { contentType: "audio/webm" } } })).toBe(true);
  });
});

describe("prepareAnswerForward", () => {
  let place: { pageId: number; pageVisitId: string };
  let written: ChatAnswerDoc[];
  let writeAnswer: jest.Mock<Promise<void>, [ChatAnswerDoc]>;
  let sink: ChatAnswerSink;

  beforeEach(() => {
    place = { pageId: 2000, pageVisitId: "visit-1" };
    written = [];
    writeAnswer = jest.fn(async (doc: ChatAnswerDoc) => { written.push(doc); });
    sink = {
      writeAnswer: (doc: ChatAnswerDoc) => writeAnswer(doc),
      currentPageId: () => place.pageId,
      currentPageVisitId: () => place.pageVisitId,
    };
  });
  afterEach(() => {
    unregisterChatAnswerSink(sink);
    clearAnswerSavesForTests();
  });

  it("forwards nothing with no sink", () => {
    expect(prepareAnswerForward(openResponse("hi"), {}, "q1")).toBeUndefined();
  });

  it("forwards nothing for an interactive's state", () => {
    registerChatAnswerSink(sink);
    expect(prepareAnswerForward(interactiveState, {}, "q1")).toBeUndefined();
  });

  it("writes only when called back, with the page and visit read when the state arrived", () => {
    registerChatAnswerSink(sink);
    const forward = prepareAnswerForward(openResponse("hi"), {}, "q1");
    place = { pageId: 3000, pageVisitId: "visit-2" };
    expect(written).toHaveLength(0);
    forward?.();
    expect(written).toEqual([{ refId: "q1", pageId: 2000, pageVisitId: "visit-1", answerText: "hi", cleared: false }]);
  });

  it("forwards a reset of a saved question answer as cleared, with no text", () => {
    registerChatAnswerSink(sink);
    prepareAnswerForward(interactiveState, {}, "q1", { resetFrom: openResponse("hi") })?.();
    expect(written).toEqual([{ refId: "q1", pageId: 2000, pageVisitId: "visit-1", cleared: true }]);
  });

  it("forwards a reset of a recording saved before the question had any state as cleared", () => {
    registerChatAnswerSink(sink);
    const recorded = {
      ...interactiveState, question_type: "open_response",
      attachments: { "audio-1.mp3": { publicPath: "p", folder: { id: "f", ownerId: "o" }, contentType: "audio/mpeg" } },
    } as IExportableAnswerMetadata;
    prepareAnswerForward(interactiveState, {}, "q1", { resetFrom: recorded })?.();
    expect(written).toEqual([{ refId: "q1", pageId: 2000, pageVisitId: "visit-1", cleared: true }]);
  });

  it("forwards nothing for a reset of an interactive's state", () => {
    registerChatAnswerSink(sink);
    expect(prepareAnswerForward(interactiveState, {}, "q1", { resetFrom: interactiveState })).toBeUndefined();
  });

  it("forwards nothing once its sink is unregistered", () => {
    registerChatAnswerSink(sink);
    unregisterChatAnswerSink(sink);
    expect(prepareAnswerForward(openResponse("hi"), {}, "q1")).toBeUndefined();
  });

  it("has the save before a turn wait for the doc's write", async () => {
    let commit: () => void = () => undefined;
    writeAnswer.mockReturnValue(new Promise<void>(resolve => { commit = resolve; }));
    registerChatAnswerSink(sink);
    prepareAnswerForward(openResponse("hi"), {}, "q1")?.();
    let settled = false;
    const wait = saveAndSettle(60000).then(() => { settled = true; });
    await Promise.resolve();
    await Promise.resolve();
    expect(settled).toBe(false);
    commit();
    await wait;
    expect(settled).toBe(true);
  });

  it("logs a refused write and does not hold the save before a turn", async () => {
    const warn = jest.spyOn(console, "warn").mockImplementation(() => undefined);
    writeAnswer.mockRejectedValue(new Error("permission-denied"));
    registerChatAnswerSink(sink);
    prepareAnswerForward(openResponse("hi"), {}, "q1")?.();
    await saveAndSettle(60000);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("answer doc not written"), "permission-denied");
    warn.mockRestore();
  });
});
