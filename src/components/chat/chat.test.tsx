import React from "react";
import { act, configure, fireEvent, render, screen } from "@testing-library/react";
import { Chat, ChatLocation, buildChatTranscript, kUnlistedPageLabel, textBoldSegments } from "./chat";
import { UseChatResult } from "./use-chat";
import { ChatConversationState, ChatTurn } from "./transport";
import { ChatDelivery, DeliveryState, kTutorUnavailable } from "./chat-contract";

configure({ testIdAttribute: "data-cy" });

const makeChat = (overrides: Partial<UseChatResult> = {}): UseChatResult => ({
  turns: [],
  status: "idle",
  error: null,
  pending: false,
  sendMessage: jest.fn().mockResolvedValue(undefined),
  header: "Chat about: Page 2 — Photosynthesis",
  state: { status: "idle", recoveryOffered: false },
  ...overrides,
});

describe("Chat component", () => {
  it("reports a draft only while the composer has focus and holds unsent text, and none once unmounted", async () => {
    const onDraftChange = jest.fn();
    const { unmount } = render(<Chat chat={makeChat()} onDraftChange={onDraftChange} />);
    const input = screen.getByTestId("chat-input") as HTMLInputElement;
    const typing = () => onDraftChange.mock.calls[onDraftChange.mock.calls.length - 1][0];
    act(() => { input.focus(); });
    expect(onDraftChange).toHaveBeenCalled();
    expect(typing()).toBe(false);
    fireEvent.change(input, { target: { value: "   " } });
    expect(typing()).toBe(false);
    fireEvent.change(input, { target: { value: "why" } });
    expect(typing()).toBe(true);
    act(() => { input.blur(); });
    expect(typing()).toBe(false);
    act(() => { input.focus(); });
    expect(typing()).toBe(true);
    fireEvent.change(input, { target: { value: "" } });
    expect(typing()).toBe(false);
    fireEvent.change(input, { target: { value: "why" } });
    await act(async () => { fireEvent.submit(screen.getByTestId("chat-composer")); });
    expect(input.value).toBe("");
    expect(typing()).toBe(false);
    fireEvent.change(input, { target: { value: "and then?" } });
    expect(typing()).toBe(true);
    unmount();
    expect(typing()).toBe(false);
  });

  it("renders the page-scope header and empty state", () => {
    render(<Chat chat={makeChat()} />);
    expect(screen.getByTestId("chat-header")).toHaveTextContent("Chat about: Page 2 — Photosynthesis");
    expect(screen.getByRole("heading", { level: 2 })).toHaveTextContent("Chat about: Page 2");
    expect(screen.getByTestId("chat-empty")).toBeInTheDocument();
  });

  it("renders turns with per-turn sender attribution in the DOM", () => {
    const turns: ChatTurn[] = [
      { id: "u1", sender: "user", text: "What is this?" },
      { id: "a1", sender: "assistant", text: "Let's think about it." },
    ];
    render(<Chat chat={makeChat({ turns })} />);
    expect(screen.getByTestId("chat-row-user")).toHaveTextContent("You said:");
    expect(screen.getByTestId("chat-row-user")).toHaveTextContent("What is this?");
    expect(screen.getByTestId("chat-row-assistant")).toHaveTextContent("Tutor said:");
    expect(screen.getByTestId("chat-row-assistant")).toHaveTextContent("Let's think about it.");
  });

  it("shows an interactive's turn with no text as asking for help, and one with text as its text", () => {
    const turns: ChatTurn[] = [
      { id: "i1", sender: "user", text: "", fromInteractive: true },
      { id: "i2", sender: "user", text: "Why did it stop?", fromInteractive: true },
      { id: "u1", sender: "user", text: "" },
    ];
    render(<Chat chat={makeChat({ turns })} />);
    const rows = screen.getAllByTestId("chat-row-user");
    expect(rows).toHaveLength(3);
    expect(rows[0]).toHaveTextContent("You, from the interactive:Asked for help");
    expect(rows[1]).toHaveTextContent("You, from the interactive:Why did it stop?");
    expect(rows[0]).not.toHaveTextContent("You said:");
    expect(rows[1]).not.toHaveTextContent("You said:");
    expect(rows[2]).toHaveTextContent("You said:");
    expect(rows[1]).not.toHaveTextContent("Asked for help");
    expect(rows[2]).not.toHaveTextContent("Asked for help");
  });

  it("renders a debug turn as a diagnostic panel (collapsed by default) toggleable open, and excludes it from the live region", () => {
    const turns: ChatTurn[] = [
      { id: "d1", sender: "assistant", text: "would forward log: {}", variant: "debug" },
    ];
    render(<Chat chat={makeChat({ turns, pending: false })} />);
    const debug = screen.getByTestId("chat-row-debug");
    expect(debug).toHaveAttribute("role", "note");
    // body is hidden by default; the label is a collapsed toggle
    const toggle = screen.getByTestId("chat-debug-toggle");
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByTestId("chat-debug-body")).not.toBeInTheDocument();
    // toggling reveals the content
    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByTestId("chat-debug-body")).toHaveTextContent("would forward log:");
    // not attributed as a tutor bubble and not announced
    expect(screen.queryByTestId("chat-row-assistant")).not.toBeInTheDocument();
    expect(screen.getByTestId("chat-live")).toHaveTextContent("");
  });

  it("copies the full debug content to the clipboard from the title bar", async () => {
    const writeText = jest.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    const turns: ChatTurn[] = [
      { id: "d1", sender: "assistant", variant: "debug", text: "full copyable text",
        debugSegments: [{ kind: "note", text: "wrapper" }, { kind: "payload", text: "SENT TO SERVER" }] },
    ];
    render(<Chat chat={makeChat({ turns })} />);
    const copy = screen.getByTestId("chat-debug-copy");
    expect(copy).toHaveAttribute("aria-label", "Copy debug content");
    await act(async () => { fireEvent.click(copy); });
    expect(writeText).toHaveBeenCalledWith("full copyable text");
    expect(copy).toHaveAttribute("aria-label", "Copied");
  });

  it("renders debug segments with the server-bound payload distinct from the wrapper note", () => {
    const turns: ChatTurn[] = [
      { id: "d1", sender: "assistant", variant: "debug", text: "wrapper\n\nSENT TO SERVER",
        debugSegments: [{ kind: "note", text: "wrapper" }, { kind: "payload", text: "SENT TO SERVER" }] },
    ];
    render(<Chat chat={makeChat({ turns })} />);
    fireEvent.click(screen.getByTestId("chat-debug-toggle"));
    const body = screen.getByTestId("chat-debug-body");
    expect(body.querySelector(".chat-debug-seg.note")).toHaveTextContent("wrapper");
    expect(body.querySelector(".chat-debug-seg.payload")).toHaveTextContent("SENT TO SERVER");
  });

  it("exposes the typing indicator to assistive tech when pending", () => {
    render(<Chat chat={makeChat({ pending: true })} />);
    const typing = screen.getByTestId("chat-typing");
    expect(typing).toHaveAttribute("role", "status");
    expect(typing).toHaveAttribute("aria-label", "Tutor is typing");
  });

  it("does not announce a reply to an earlier turn when the student's answer is quiet", () => {
    const turns: ChatTurn[] = [
      { id: "u1", sender: "user", text: "hi" },
      { id: "a1", sender: "assistant", text: "About the log.", answersEarlier: true },
      { id: "a2", sender: "assistant", text: "Hello.", quiet: true },
    ];
    render(<Chat chat={makeChat({ turns, pending: false })} />);
    expect(screen.getByTestId("chat-live").textContent).toBe("");
  });

  it("announces the completed assistant reply via a polite live region", () => {
    const turns: ChatTurn[] = [{ id: "a1", sender: "assistant", text: "Here is a hint." }];
    render(<Chat chat={makeChat({ turns, pending: false })} />);
    const live = screen.getByTestId("chat-live");
    expect(live).toHaveAttribute("aria-live", "polite");
    expect(live).toHaveTextContent("Tutor said: Here is a hint.");
  });

  it("announces a bold reply without its asterisks", () => {
    const turns: ChatTurn[] = [{ id: "a1", sender: "assistant", text: "Open **Terrain Setup** now." }];
    render(<Chat chat={makeChat({ turns, pending: false })} />);
    expect(screen.getByTestId("chat-live").textContent).toBe("Tutor said: Open Terrain Setup now.");
  });

  it("surfaces an error row instead of spinning forever", () => {
    render(<Chat chat={makeChat({ status: "error", error: kTutorUnavailable })} />);
    const err = screen.getByTestId("chat-error");
    expect(err).toHaveAttribute("role", "alert");
    expect(err).toHaveTextContent("isn't available");
  });

  it("has a labeled composer and an accessible send button that is disabled when empty", () => {
    render(<Chat chat={makeChat()} />);
    expect(screen.getByLabelText("Message the tutor")).toBe(screen.getByTestId("chat-input"));
    expect(screen.getByTestId("chat-send")).toBeDisabled();
  });

  it("stops the composer at the contract's 4,000-character message limit", () => {
    render(<Chat chat={makeChat()} />);
    expect((screen.getByTestId("chat-input") as HTMLInputElement).maxLength).toBe(4000);
  });

  it("sends a message, clears the input, and calls sendMessage", async () => {
    const sendMessage = jest.fn().mockResolvedValue(undefined);
    render(<Chat chat={makeChat({ sendMessage })} />);
    const input = screen.getByTestId("chat-input") as HTMLInputElement;
    fireEvent.change(input, { target: { value: "hello" } });
    expect(screen.getByTestId("chat-send")).not.toBeDisabled();
    await act(async () => {
      fireEvent.submit(screen.getByTestId("chat-composer"));
    });
    expect(sendMessage).toHaveBeenCalledWith("hello");
    expect(input.value).toBe("");
  });

  it("renders a labeled close control when onClose is provided", () => {
    const onClose = jest.fn();
    render(<Chat chat={makeChat()} onClose={onClose} closeLabel="Collapse chat" />);
    const close = screen.getByTestId("chat-close");
    expect(close).toHaveAttribute("aria-label", "Collapse chat");
    fireEvent.click(close);
    expect(onClose).toHaveBeenCalled();
  });

  it("shows no copy control when there is no real conversation to copy", () => {
    // empty conversation
    const { rerender } = render(<Chat chat={makeChat()} />);
    expect(screen.queryByTestId("chat-copy")).not.toBeInTheDocument();
    // a debug-only conversation is still nothing to copy
    rerender(<Chat chat={makeChat({ turns: [
      { id: "d1", sender: "assistant", variant: "debug", text: "would send: {}" },
    ] })} />);
    expect(screen.queryByTestId("chat-copy")).not.toBeInTheDocument();
  });

  it("copies the conversation as a markdown transcript from the header", async () => {
    const writeText = jest.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    const turns: ChatTurn[] = [
      { id: "u1", sender: "user", text: "How do I read the graph?" },
      { id: "a1", sender: "assistant", text: "Each line is one zone." },
    ];
    render(<Chat chat={makeChat({ turns })} transcriptTitle="Wildfire, Page 3: Zones" />);
    const copy = screen.getByTestId("chat-copy");
    expect(copy).toHaveAttribute("aria-label", "Copy conversation");
    await act(async () => { fireEvent.click(copy); });
    expect(writeText).toHaveBeenCalledWith(
      "### Tutor chat — Wildfire, Page 3: Zones\n\n" +
      "**You:** How do I read the graph?\n\n" +
      "**Tutor:** Each line is one zone.");
    expect(copy).toHaveAttribute("aria-label", "Copied");
  });
});

describe("buildChatTranscript", () => {
  it("labels speakers, skips debug/empty turns, and includes the scope heading", () => {
    const turns: ChatTurn[] = [
      { id: "u1", sender: "user", text: "How do I read the graph?" },
      { id: "a1", sender: "assistant", text: "Each line is one zone." },
      { id: "d1", sender: "assistant", variant: "debug", text: "would send: {}" },
      { id: "a2", sender: "assistant", text: "   " },
    ];
    expect(buildChatTranscript(turns, "Wildfire, Page 3: Zones")).toBe(
      "### Tutor chat — Wildfire, Page 3: Zones\n\n" +
      "**You:** How do I read the graph?\n\n" +
      "**Tutor:** Each line is one zone.");
  });

  it("copies an interactive's turn with no text as asking for help", () => {
    const turns: ChatTurn[] = [
      { id: "i1", sender: "user", text: "", fromInteractive: true },
      { id: "a1", sender: "assistant", text: "Try the wind slider." },
    ];
    expect(buildChatTranscript(turns)).toBe("**You (from the interactive):** Asked for help\n\n**Tutor:** Try the wind slider.");
  });

  it("omits the heading when no title is given", () => {
    expect(buildChatTranscript([{ id: "u1", sender: "user", text: "hi" }])).toBe("**You:** hi");
  });
});

const kA = 1;
const kB = 2;
const label = (at: ChatLocation, withActivity: boolean) =>
  `${withActivity ? `Activity ${at.activityId}, page` : "Page"} ${at.pageId}`;

describe("Chat views and dividers", () => {
  const turns: ChatTurn[] = [
    { id: "u1", sender: "user", text: "one", activityId: kA, pageId: 1 },
    { id: "a1", sender: "assistant", text: "reply one", activityId: kA, pageId: 1 },
    { id: "u2", sender: "user", text: "two", activityId: kA, pageId: 2 },
    { id: "u3", sender: "user", text: "other activity", activityId: kB, pageId: 1 },
  ];

  it("puts a heading before each page in the activity view", () => {
    render(<Chat chat={makeChat({ turns: turns.slice(0, 3) })} view="activity" current={{ activityId: kA, pageId: 2 }}
      dividerLabel={label} />);
    const dividers = screen.getAllByTestId("chat-page-divider");
    expect(dividers.map(d => d.tagName)).toEqual(["H3", "H3"]);
    expect(dividers.map(d => d.textContent)).toEqual(["Page 1", "Page 2"]);
  });

  it("shows only the current page's turns, with no divider, in the page view", () => {
    render(<Chat chat={makeChat({ turns })} view="page" current={{ activityId: kA, pageId: 2 }} dividerLabel={label} />);
    expect(screen.getAllByTestId("chat-row-user").map(r => r.textContent)).toEqual(["You said:two"]);
    expect(screen.queryByTestId("chat-page-divider")).not.toBeInTheDocument();
  });

  it("hides another activity's turns in the activity view and shows them in the sequence view", () => {
    const { rerender } = render(<Chat chat={makeChat({ turns })} view="activity"
      current={{ activityId: kA, pageId: 2 }} dividerLabel={label} />);
    expect(screen.queryByText("other activity")).not.toBeInTheDocument();
    rerender(<Chat chat={makeChat({ turns })} view="sequence" current={{ activityId: kA, pageId: 2 }}
      dividerLabel={label} />);
    expect(screen.getByText("other activity")).toBeInTheDocument();
    expect(screen.getAllByTestId("chat-page-divider").map(d => d.textContent))
      .toEqual(["Activity 1, page 1", "Page 2", "Activity 2, page 1"]);
  });

  it("tells the same page id apart across activities in the page view", () => {
    const shared: ChatTurn[] = [
      { id: "u1", sender: "user", text: "in A", activityId: kA, pageId: 1000 },
      { id: "u2", sender: "user", text: "in B", activityId: kB, pageId: 1000 },
    ];
    render(<Chat chat={makeChat({ turns: shared })} view="page" current={{ activityId: kB, pageId: 1000 }} />);
    expect(screen.queryByText("in A")).not.toBeInTheDocument();
    expect(screen.getByText("in B")).toBeInTheDocument();
  });

  it("shows every turn without a view", () => {
    render(<Chat chat={makeChat({ turns })} />);
    expect(screen.getAllByTestId("chat-row-user")).toHaveLength(3);
  });

  it("offers a view control with one button per view, and none with a single view", () => {
    const onViewChange = jest.fn();
    const { rerender } = render(<Chat chat={makeChat()} view="page" views={["page", "activity", "sequence"]}
      onViewChange={onViewChange} current={{ activityId: kA, pageId: 1 }} />);
    const group = screen.getByTestId("chat-view-control");
    expect(group).toHaveAttribute("role", "group");
    expect(group).toHaveAttribute("aria-label", "Show messages from");
    const buttons = screen.getAllByRole("button", { pressed: false }).concat(screen.getAllByRole("button", { pressed: true }));
    expect(buttons.map(b => b.textContent).sort()).toEqual(["This activity", "This page", "Whole sequence"]);
    expect(screen.getByRole("button", { name: "This page" })).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByRole("button", { name: "This activity" })).toHaveAttribute("aria-pressed", "false");
    fireEvent.click(screen.getByRole("button", { name: "This activity" }));
    expect(onViewChange).toHaveBeenCalledWith("activity");
    rerender(<Chat chat={makeChat()} view="page" views={["page"]} onViewChange={onViewChange}
      current={{ activityId: kA, pageId: 1 }} />);
    expect(screen.queryByTestId("chat-view-control")).not.toBeInTheDocument();
  });

  it("puts no divider before a turn with no page", () => {
    const dividerLabel = jest.fn(label);
    const mixed: ChatTurn[] = [
      { id: "d1", sender: "assistant", text: "debug", variant: "debug" },
      { id: "u1", sender: "user", text: "one", activityId: kA, pageId: 1 },
    ];
    render(<Chat chat={makeChat({ turns: mixed })} view="sequence" current={{ activityId: kA, pageId: 1 }}
      dividerLabel={dividerLabel} />);
    expect(screen.getAllByTestId("chat-page-divider")).toHaveLength(1);
    expect(dividerLabel).toHaveBeenCalledTimes(1);
    expect(dividerLabel).toHaveBeenCalledWith({ activityId: kA, pageId: 1 }, true);
  });

  it("copies each page heading before the first copied message on that page", () => {
    const blankFirst: ChatTurn[] = [
      { id: "u1", sender: "user", text: "one", activityId: kA, pageId: 1 },
      { id: "a1", sender: "assistant", text: " ", activityId: kA, pageId: 2 },
      { id: "u2", sender: "user", text: "two", activityId: kA, pageId: 2 },
    ];
    expect(buildChatTranscript(blankFirst, undefined, label, "activity")).toBe(
      "#### Page 1\n\n**You:** one\n\n#### Page 2\n\n**You:** two");
  });

  it("never re-announces a reply when the view changes", () => {
    const replies: ChatTurn[] = [
      { id: "u1", sender: "user", text: "one", activityId: kA, pageId: 1 },
      { id: "a1", sender: "assistant", text: "reply on page one", activityId: kA, pageId: 1 },
    ];
    const at = { activityId: kA, pageId: 2 };
    const { rerender } = render(<Chat chat={makeChat({ turns: replies })} view="activity" current={at} />);
    const live = screen.getByTestId("chat-live");
    expect(live).toHaveTextContent("Tutor said: reply on page one");
    rerender(<Chat chat={makeChat({ turns: replies })} view="page" current={at} />);
    expect(live).toHaveTextContent("Tutor said: reply on page one");
  });

  it("words the empty state for the view", () => {
    const { rerender } = render(<Chat chat={makeChat()} view="activity" current={{ activityId: kA, pageId: 1 }} />);
    expect(screen.getByTestId("chat-empty")).toHaveTextContent("Ask the tutor about this activity.");
    rerender(<Chat chat={makeChat()} />);
    expect(screen.getByTestId("chat-empty")).toHaveTextContent("Ask the tutor about this page.");
  });

  it("copies the visible turns with page headings from the header", async () => {
    const writeText = jest.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    render(<Chat chat={makeChat({ turns })} view="activity" current={{ activityId: kA, pageId: 2 }}
      dividerLabel={label} />);
    await act(async () => { fireEvent.click(screen.getByTestId("chat-copy")); });
    expect(writeText).toHaveBeenCalledWith(
      "#### Page 1\n\n**You:** one\n\n**Tutor:** reply one\n\n#### Page 2\n\n**You:** two");
  });

  it("copies page headings in the transcript", () => {
    expect(buildChatTranscript(turns.slice(0, 3), "Wildfire", label, "activity")).toBe(
      "### Tutor chat — Wildfire\n\n#### Page 1\n\n**You:** one\n\n**Tutor:** reply one\n\n" +
      "#### Page 2\n\n**You:** two");
  });
});

describe("textBoldSegments", () => {
  it("bolds paired markers and keeps an unpaired one", () => {
    expect(textBoldSegments("a **b** c")).toEqual([
      { text: "a ", bold: false }, { text: "b", bold: true }, { text: " c", bold: false },
    ]);
    expect(textBoldSegments("a **b")).toEqual([{ text: "a **b", bold: false }]);
    expect(textBoldSegments("****")).toEqual([{ text: "****", bold: false }]);
    expect(textBoldSegments("a****b")).toEqual([{ text: "a****b", bold: false }]);
    expect(textBoldSegments("**a** **b**").filter(seg => seg.bold)).toHaveLength(2);
    expect(textBoldSegments("**a **b** c**")).toEqual([
      { text: "a ", bold: true }, { text: "b", bold: false }, { text: " c", bold: true },
    ]);
  });

  it("renders bold as strong and markup as literal text", () => {
    const turns: ChatTurn[] = [
      { id: "a1", sender: "assistant", text: "Look at **the wind** now" },
      { id: "a2", sender: "assistant", text: "<b>x</b>" },
    ];
    render(<Chat chat={makeChat({ turns })} />);
    const [first, second] = screen.getAllByTestId("chat-row-assistant");
    expect(first.querySelector("strong")).toHaveTextContent("the wind");
    expect(second.querySelector("b")).toBeNull();
    expect(second).toHaveTextContent("<b>x</b>");
  });

  it("copies the markers as typed", () => {
    expect(buildChatTranscript([{ id: "a1", sender: "assistant", text: "a **b**" }])).toBe("**Tutor:** a **b**");
  });
});

describe("Chat replies, notices and intro", () => {
  it("shows the error code small in the error row, and no code without one", () => {
    const { rerender } = render(<Chat chat={makeChat({ status: "error", error: kTutorUnavailable, errorCode: "PROVIDER_ERROR" })} />);
    const code = screen.getByTestId("chat-error").querySelector(".chat-error-code");
    expect(code).toHaveTextContent("(Code: PROVIDER_ERROR)");
    expect(screen.getByTestId("chat-error")).toHaveTextContent(`${kTutorUnavailable} (Code: PROVIDER_ERROR)`);
    rerender(<Chat chat={makeChat({ status: "error", error: kTutorUnavailable })} />);
    expect(screen.getByTestId("chat-error")).toHaveTextContent(kTutorUnavailable);
    expect(screen.getByTestId("chat-error").querySelector(".chat-error-code")).toBeNull();
  });

  it("lists a reply's highlights after it, and none without them", () => {
    const turns: ChatTurn[] = [
      { id: "a1", sender: "assistant", text: "Look here", highlights: [{ label: "Wind control" }, { label: "Graph" }] },
      { id: "a2", sender: "assistant", text: "No pointers" },
    ];
    render(<Chat chat={makeChat({ turns })} />);
    const lists = screen.getAllByTestId("chat-highlights");
    expect(lists).toHaveLength(1);
    expect(lists[0].previousElementSibling).toHaveTextContent("Tutor points to:");
    expect(Array.from(lists[0].querySelectorAll("li")).map(li => li.textContent)).toEqual(["Wind control", "Graph"]);
    expect(screen.getAllByTestId("chat-row-assistant")[0].nextElementSibling?.nextElementSibling).toBe(lists[0]);
  });

  it("announces a reply with the labels it points to", () => {
    const turns: ChatTurn[] = [
      { id: "a1", sender: "assistant", text: "Look here", highlights: [{ label: "Wind control" }, { label: "Graph" }] },
    ];
    render(<Chat chat={makeChat({ turns })} />);
    expect(screen.getByTestId("chat-live")).toHaveTextContent("Tutor said: Look here Tutor points to: Wind control, Graph");
  });

  it("attributes a delivery notice and keeps it out of the live region", () => {
    const turns: ChatTurn[] = [
      { id: "a1", sender: "assistant", text: "Earlier reply" },
      { id: "n1", sender: "system", text: "This conversation is closed." },
    ];
    render(<Chat chat={makeChat({ turns })} />);
    expect(screen.getByTestId("chat-row-system")).toHaveTextContent("Tutor notice:This conversation is closed.");
    expect(screen.getByTestId("chat-live")).toHaveTextContent("Tutor said: Earlier reply");
    expect(buildChatTranscript(turns)).toBe("**Tutor:** Earlier reply\n\n**Tutor notice:** This conversation is closed.");
  });

  it("announces a system line that arrives as a reply does, and not one that is quiet or answers an earlier turn", () => {
    const help: ChatTurn = { id: "i1", sender: "user", text: "", fromInteractive: true };
    const line: ChatTurn = { id: "a1-help-line", sender: "system", text: "Nothing new to add yet.", arrival: true };
    const { rerender } = render(<Chat chat={makeChat({ turns: [help, line] })} />);
    expect(screen.getByTestId("chat-live").textContent).toBe("Tutor notice: Nothing new to add yet.");
    rerender(<Chat chat={makeChat({ turns: [help, { ...line, quiet: true }] })} />);
    expect(screen.getByTestId("chat-live").textContent).toBe("");
    const typed: ChatTurn = { id: "u2", sender: "user", text: "next" };
    rerender(<Chat chat={makeChat({ turns: [help, typed, { ...line, answersEarlier: true }] })} />);
    expect(screen.getByTestId("chat-live").textContent).toBe("");
  });

  it("announces each of two identical Help lines in a row afresh", () => {
    const help: ChatTurn = { id: "i1", sender: "user", text: "", fromInteractive: true };
    const line = (id: string): ChatTurn => ({ id, sender: "system", text: "Nothing new to add yet.", arrival: true });
    const { rerender } = render(<Chat chat={makeChat({ turns: [help, line("h1")] })} />);
    const live = screen.getByTestId("chat-live");
    const first = live.firstChild;
    expect(live.textContent).toBe("Tutor notice: Nothing new to add yet.");
    rerender(<Chat chat={makeChat({ turns: [help, line("h1"), line("h2")] })} />);
    expect(live.textContent).toBe("Tutor notice: Nothing new to add yet.");
    expect(live.firstChild).not.toBe(first);
    expect(first?.isConnected).toBe(false);
  });

  it("shows the intro in place of the empty state, without announcing or copying it", async () => {
    const writeText = jest.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    const turns: ChatTurn[] = [{ id: "u1", sender: "user", text: "hi" }];
    const { rerender } = render(<Chat chat={makeChat()} intro="I can help with this activity." />);
    expect(screen.getByTestId("chat-intro")).toHaveTextContent("I can help with this activity.");
    expect(screen.queryByTestId("chat-empty")).not.toBeInTheDocument();
    rerender(<Chat chat={makeChat({ turns })} intro="I can help with this activity." />);
    expect(screen.getByTestId("chat-live")).not.toHaveTextContent("I can help");
    await act(async () => { fireEvent.click(screen.getByTestId("chat-copy")); });
    expect(writeText).toHaveBeenCalledWith("**You:** hi");
  });
});

describe("Chat recovery row", () => {
  const delivery = (state: DeliveryState): ChatDelivery => ({ id: "d1", messageId: "u1", state, code: "SOME_CODE" });
  const offered = (state: DeliveryState): ChatConversationState =>
    ({ status: "error", delivery: delivery(state), recoveryOffered: true });

  it.each([
    ["retryable", "Try again", "retry"],
    ["unknown", "Check for a reply", "retry"],
    ["failed", "Keep going", "continue"],
    ["blocked", "Keep going", "continue"],
    ["closed", "Start a new chat", "new_session"],
  ] as [DeliveryState, string, string][])("offers the %s action", async (state, buttonLabel, action) => {
    let settle: (accepted: boolean) => void = () => undefined;
    const recover = jest.fn(() => new Promise<boolean>(resolve => { settle = resolve; }));
    render(<Chat chat={makeChat({ state: offered(state), recover })} />);
    const row = screen.getByTestId("chat-recovery");
    expect(row.parentElement).toBe(screen.getByTestId("chat-recovery-status"));
    expect(row).toHaveTextContent("(Code: SOME_CODE)");
    const button = screen.getByTestId("chat-recovery-action");
    expect(button).toHaveTextContent(buttonLabel);
    await act(async () => { fireEvent.click(button); });
    expect(recover).toHaveBeenCalledWith(action);
    expect(button).toBeDisabled();
    await act(async () => { settle(true); });
    expect(button).not.toBeDisabled();
  });

  it("words a policy refusal by its code, without the code, and keeps the failed action", () => {
    const state: ChatConversationState = {
      status: "error", recoveryOffered: true,
      delivery: { id: "d1", messageId: "u1", state: "failed", code: "DEVELOPER_POLICY_BLOCKED" },
    };
    render(<Chat chat={makeChat({ state, recover: jest.fn() })} />);
    const row = screen.getByTestId("chat-recovery");
    expect(row).toHaveTextContent("I can't help with that message. Try asking another way.");
    expect(row).not.toHaveTextContent("DEVELOPER_POLICY_BLOCKED");
    expect(row.querySelector(".chat-recovery-code")).toBeNull();
    expect(screen.getByTestId("chat-recovery-action")).toHaveTextContent("Keep going");
  });

  it("words a misuse pause by its code, shows the code, and keeps the retry action", () => {
    const state: ChatConversationState = {
      status: "error", recoveryOffered: true,
      delivery: { id: "d1", messageId: "u1", state: "retryable", code: "DEVELOPER_MISUSE_REVIEW_REQUIRED" },
    };
    render(<Chat chat={makeChat({ state, recover: jest.fn() })} />);
    const row = screen.getByTestId("chat-recovery");
    expect(row).toHaveTextContent("The tutor is paused for now. Tell your teacher.");
    expect(row.querySelector(".chat-recovery-code")).toHaveTextContent("(Code: DEVELOPER_MISUSE_REVIEW_REQUIRED)");
    expect(screen.getByTestId("chat-recovery-action")).toHaveTextContent("Try again");
  });

  it("offers no button when the transport cannot recover", () => {
    render(<Chat chat={makeChat({ state: offered("failed") })} />);
    expect(screen.getByTestId("chat-recovery")).toBeInTheDocument();
    expect(screen.queryByTestId("chat-recovery-action")).not.toBeInTheDocument();
  });

  it("names the page of an affected message the view hides", () => {
    const turns: ChatTurn[] = [
      { id: "u1", sender: "user", text: "one", activityId: kA, pageId: 1 },
      { id: "u2", sender: "user", text: "two", activityId: kA, pageId: 2 },
    ];
    const state = offered("blocked");
    const { rerender } = render(<Chat chat={makeChat({ turns, state })} view="page"
      current={{ activityId: kA, pageId: 2 }} dividerLabel={label} />);
    expect(screen.getByTestId("chat-recovery-place")).toHaveTextContent("Your message is on Page 1.");
    rerender(<Chat chat={makeChat({ turns, state })} view="page" current={{ activityId: kB, pageId: 5 }}
      dividerLabel={label} />);
    expect(screen.getByTestId("chat-recovery-place")).toHaveTextContent("Your message is on Activity 1, page 1.");
    rerender(<Chat chat={makeChat({ turns, state })} view="activity" current={{ activityId: kA, pageId: 2 }}
      dividerLabel={label} />);
    expect(screen.queryByTestId("chat-recovery-place")).not.toBeInTheDocument();
  });

  it("names a page the outline doesn't list as an earlier page", () => {
    const turns: ChatTurn[] = [
      { id: "u1", sender: "user", text: "one", activityId: kA, pageId: 1 },
      { id: "u2", sender: "user", text: "two", activityId: kA, pageId: 2 },
    ];
    render(<Chat chat={makeChat({ turns, state: offered("blocked") })} view="page"
      current={{ activityId: kA, pageId: 2 }} dividerLabel={() => kUnlistedPageLabel} />);
    expect(screen.getByTestId("chat-recovery-place")).toHaveTextContent(/^Your message is on an earlier page\.$/);
  });

  it("tells the student to tell their teacher for a blocked delivery, and still lets them keep going", () => {
    render(<Chat chat={makeChat({ state: offered("blocked"), recover: jest.fn() })} />);
    expect(screen.getByTestId("chat-recovery")).toHaveTextContent("Tell your teacher.");
    expect(screen.getByTestId("chat-recovery-action")).toHaveTextContent("Keep going");
  });

  it("shows no row unless recovery is offered, inside a status region mounted before it", () => {
    render(<Chat chat={makeChat({ state: { status: "generating", delivery: delivery("unknown"), recoveryOffered: false } })} />);
    expect(screen.queryByTestId("chat-recovery")).not.toBeInTheDocument();
    const region = screen.getByTestId("chat-recovery-status");
    expect(region).toHaveAttribute("role", "status");
    expect(region).toBeEmptyDOMElement();
  });

  it("marks the composer unavailable without disabling it, keeps focus and refuses Enter", async () => {
    const sendMessage = jest.fn().mockResolvedValue(undefined);
    const { rerender } = render(<Chat chat={makeChat({ sendMessage })} />);
    const input = screen.getByTestId("chat-input");
    input.focus();
    fireEvent.change(input, { target: { value: "hello" } });
    rerender(<Chat chat={makeChat({ sendMessage, state: offered("failed"), recover: jest.fn() })} />);
    expect(input).toHaveAttribute("aria-disabled", "true");
    expect(input).not.toBeDisabled();
    expect(screen.getByTestId("chat-send")).toHaveAttribute("aria-disabled", "true");
    expect(input).toHaveFocus();
    await act(async () => { fireEvent.submit(screen.getByTestId("chat-composer")); });
    expect(sendMessage).not.toHaveBeenCalled();
  });

  it("returns focus to the composer when the row clears after an action here", async () => {
    const recover = jest.fn().mockResolvedValue(true);
    const { rerender } = render(<Chat chat={makeChat({ state: offered("failed"), recover })} />);
    const button = screen.getByTestId("chat-recovery-action");
    button.focus();
    await act(async () => { fireEvent.click(button); });
    rerender(<Chat chat={makeChat({ recover })} />);
    expect(screen.getByTestId("chat-input")).toHaveFocus();
  });

  it("leaves focus alone when the backend clears the row after a refused action", async () => {
    const recover = jest.fn().mockResolvedValue(false);
    const { rerender } = render(
      <><Chat chat={makeChat({ state: offered("failed"), recover })} /><button data-cy="elsewhere">x</button></>);
    await act(async () => { fireEvent.click(screen.getByTestId("chat-recovery-action")); });
    screen.getByTestId("elsewhere").focus();
    rerender(<><Chat chat={makeChat({ recover })} /><button data-cy="elsewhere">x</button></>);
    expect(screen.getByTestId("elsewhere")).toHaveFocus();
  });

  it("leaves focus where the student moved it before the row clears after an action here", async () => {
    const recover = jest.fn().mockResolvedValue(true);
    const { rerender } = render(
      <><Chat chat={makeChat({ state: offered("failed"), recover })} /><button data-cy="elsewhere">x</button></>);
    await act(async () => { fireEvent.click(screen.getByTestId("chat-recovery-action")); });
    screen.getByTestId("elsewhere").focus();
    rerender(<><Chat chat={makeChat({ recover })} /><button data-cy="elsewhere">x</button></>);
    expect(screen.getByTestId("elsewhere")).toHaveFocus();
  });

  it("leaves focus alone when the backend clears the row with no action taken", () => {
    const { rerender } = render(
      <><Chat chat={makeChat({ state: offered("unknown"), recover: jest.fn() })} /><button data-cy="elsewhere">x</button></>);
    screen.getByTestId("elsewhere").focus();
    rerender(<><Chat chat={makeChat({ recover: jest.fn() })} /><button data-cy="elsewhere">x</button></>);
    expect(screen.getByTestId("elsewhere")).toHaveFocus();
  });
});

describe("Chat quiet turns", () => {
  it("shows a quiet reply without announcing it or scrolling, and an ordinary one after it does both", () => {
    const earlier: ChatTurn[] = [{ id: "a0", sender: "assistant", text: "Earlier reply" }];
    const { rerender } = render(<Chat chat={makeChat({ turns: earlier })} />);
    const list = screen.getByTestId("chat-messages");
    let scrolls = 0;
    Object.defineProperty(list, "scrollTop", { configurable: true, get: () => 0, set: () => { scrolls++; } });
    const withQuiet: ChatTurn[] = [...earlier, { id: "a1", sender: "assistant", text: "Past reply", quiet: true }];
    rerender(<Chat chat={makeChat({ turns: withQuiet })} />);
    expect(screen.getByText("Past reply")).toBeInTheDocument();
    expect(screen.getByTestId("chat-live")).toHaveTextContent("Tutor said: Earlier reply");
    expect(scrolls).toBe(0);
    rerender(<Chat chat={makeChat({ turns: [...withQuiet, { id: "a2", sender: "assistant", text: "New reply" }] })} />);
    expect(screen.getByTestId("chat-live")).toHaveTextContent("Tutor said: New reply");
    expect(scrolls).toBe(1);
  });

  it("scrolls to the newest message when the view widens", () => {
    const turns: ChatTurn[] = [
      { id: "u1", sender: "user", text: "Earlier page", activityId: 1, pageId: 1 },
      { id: "u2", sender: "user", text: "This page", activityId: 1, pageId: 2 },
    ];
    const current = { activityId: 1, pageId: 2 };
    const { rerender } = render(<Chat chat={makeChat({ turns })} view="page" current={current} />);
    const list = screen.getByTestId("chat-messages");
    let scrolls = 0;
    Object.defineProperty(list, "scrollTop", { configurable: true, get: () => 0, set: () => { scrolls++; } });
    rerender(<Chat chat={makeChat({ turns })} view="activity" current={current} />);
    expect(screen.getByText("Earlier page")).toBeInTheDocument();
    expect(scrolls).toBe(1);
  });

  it("neither re-announces an earlier reply nor scrolls when a wait ends quietly", () => {
    const earlier: ChatTurn[] = [
      { id: "a0", sender: "assistant", text: "Earlier reply" },
      { id: "u1", sender: "user", text: "And now?" },
    ];
    const { rerender } = render(<Chat chat={makeChat({ turns: earlier, pending: true })} />);
    const list = screen.getByTestId("chat-messages");
    let scrolls = 0;
    Object.defineProperty(list, "scrollTop", { configurable: true, get: () => 0, set: () => { scrolls++; } });
    rerender(<Chat chat={makeChat({ turns: [...earlier, { id: "a1", sender: "assistant", text: "Late", quiet: true }] })} />);
    expect(screen.getByTestId("chat-live")).not.toHaveTextContent("Earlier reply");
    expect(scrolls).toBe(0);
  });
});
