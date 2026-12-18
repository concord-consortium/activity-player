import { IExportableAnswerMetadata, IExportableMultipleChoiceAnswerMetadata } from "../../types";
import { trackAnswerWrite } from "../interactive-host/answer-saves";

// A saved question answer, as the student sees it and never with whether it is right, for the
// conversation's `answer` doc.
export type AnswerFields = { answerText: string; cleared: false } | { cleared: true };

export type ChatAnswerDoc = { refId: string; pageId: number; pageVisitId: string } & AnswerFields;

export const kAnswerTextMax = 16384;
export const kDrawingNoText = "(drawing, no text)";

const choiceText = (answer: IExportableMultipleChoiceAnswerMetadata, authoredState: unknown) => {
  const authoredChoices = (authoredState as { choices?: unknown } | null | undefined)?.choices;
  const choices: Array<{ id?: unknown; content?: unknown }> = Array.isArray(authoredChoices) ? authoredChoices : [];
  const ids: unknown = answer.answer?.choice_ids;
  return (Array.isArray(ids) ? ids : [])
    .map(id => choices.find(c => c != null && String(c.id) === String(id))?.content)
    .filter((content): content is string => typeof content === "string" && content !== "")
    .join(", ");
};

const imageText = (answer: { text?: unknown; image_url?: unknown } | undefined) =>
  (typeof answer?.text === "string" && answer.text) || (answer?.image_url ? kDrawingNoText : "");

// The answer's fields for the three question types, or undefined for any other answer (`interactive_state`).
// Multiple choice never uses `answer_text`, which marks the correct choices.
export const answerFieldsOf = (answer: IExportableAnswerMetadata, authoredState: unknown): AnswerFields | undefined => {
  const text =
    answer.type === "open_response_answer" ? (typeof answer.answer === "string" ? answer.answer : "")
    : answer.type === "image_question_answer" ? imageText(answer.answer)
    : answer.type === "multiple_choice_answer" ? choiceText(answer, authoredState)
    : undefined;
  if (text === undefined) return undefined;
  return text === "" ? { cleared: true } : { answerText: text.slice(0, kAnswerTextMax), cleared: false };
};

export interface ChatAnswerSink {
  writeAnswer(doc: ChatAnswerDoc): Promise<void>;
  currentPageId(): number;
  currentPageVisitId(): string;
}

let answerSink: ChatAnswerSink | null = null;
export const registerChatAnswerSink = (sink: ChatAnswerSink) => { answerSink = sink; };
export const unregisterChatAnswerSink = (sink: ChatAnswerSink) => { if (answerSink === sink) answerSink = null; };

// Called when the state arrives, so the doc keeps that page and visit even if the answer write's lookup
// finishes after a page change; the returned callback runs once the answer's batch commit is issued.
// `resetFrom` is the saved answer a Clear & start over replaces, which is forwarded as cleared.
// Never throws, so the answer save it rides on goes ahead whatever the answer holds.
export const prepareAnswerForward = (
  answer: IExportableAnswerMetadata, authoredState: unknown, refId: string, resetFrom?: IExportableAnswerMetadata
) => {
  try {
    const sink = answerSink;
    const fields = sink && (answerFieldsOf(answer, authoredState)
      ?? (resetFrom && answerFieldsOf(resetFrom, authoredState) ? { cleared: true as const } : undefined));
    if (!sink || !fields) return undefined;
    const place = { refId, pageId: sink.currentPageId(), pageVisitId: sink.currentPageVisitId() };
    return () => trackAnswerWrite(sink.writeAnswer({ ...place, ...fields })
      .catch(e => console.warn("[chat] answer doc not written:", (e as Error)?.message)));
  } catch (e) {
    console.warn("[chat] answer doc not prepared:", (e as Error)?.message);
    return undefined;
  }
};
