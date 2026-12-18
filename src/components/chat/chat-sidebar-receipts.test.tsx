import React, { useEffect } from "react";
import { act, configure, fireEvent, render, screen } from "@testing-library/react";
import { ChatOutlineActivity, ChatSidebar } from "./chat-sidebar";
import { ChatIdentity } from "./chat-eligibility";
import { AssistantMatch, matchAssistant } from "./assistant-lookup";
import { forwardInteractiveLog, getChatLogSink, unregisterChatLogSink } from "./chat-log-forwarder";
import { Activity } from "../../types";
import { installFakeLocks, removeFakeLocks } from "../../test-utils/fake-lock-manager";
import { getVisiblePages } from "../../utilities/page-walk";
import _activity from "../../data/version-2/sample-new-sections-activity-1.json";
import {
  addHostedInteractive, basisOf, removeHostedInteractive, resetInteractiveHostForTests, setHostedSupport
} from "../interactive-host/interactive-host";
import { MockInteractivePhone } from "../../test-utils/mock-interactive-phone";

configure({ testIdAttribute: "data-cy" });

jest.mock("../../lib/logger", () => ({ Logger: { log: jest.fn() } }));
jest.mock("./assistant-lookup", () => ({
  ...jest.requireActual("./assistant-lookup"),
  matchAssistant: jest.fn(),
}));

// The live transport runs as is against a stand-in Firestore that keeps the docs it writes and delivers them,
// with the backend's docs a test adds, to the messages listener.
interface IDoc { id: string; data: any }
const written: IDoc[] = [];
const backend: IDoc[] = [];
let messagesCb: ((snap: any) => void) | undefined;

jest.mock("../../firebase-db", () => {
  const query: any = {
    orderBy: () => query,
    where: () => query,
    onSnapshot: (_options: any, cb: (snap: any) => void) => {
      messagesCb = cb;
      return () => { if (messagesCb === cb) messagesCb = undefined; };
    },
  };
  let ids = 0;
  return {
    getChatMessagesRef: () => ({
      ...query,
      add: async (data: any) => { written.push({ id: `auto-${++ids}`, data }); },
      doc: (given?: string) => {
        const id = given ?? `auto-${++ids}`;
        return { id, set: async (data: any) => { written.push({ id, data }); } };
      },
    }),
    getChatParentRef: () => ({ onSnapshot: () => () => undefined }),
    chatServerTimestamp: () => "SERVER_TS",
  };
});

const activity = { ..._activity, id: 9, name: "Wildfire" } as unknown as Activity;
const [page1, page2] = getVisiblePages(activity);
const identity: ChatIdentity = {
  source: "s", activityUrl: "https://authoring.concord.org/activities/9", learner: { uid: "uid-1", offeringId: "77" },
  ownerFields: { platform_id: "p", platform_user_id: "555", context_id: "c", resource_link_id: "77" },
};
const outline: ChatOutlineActivity[] = [{ id: 9, name: "Wildfire", pages: [page1, page2] }];
const match: AssistantMatch = {
  provider: "foreverlearning", view: "page", studentCanChooseView: false, forwardLogsWhileClosed: false,
  uploadInteractiveState: false, pageIds: [page1.id],
};
const sidebar = (p: typeof page1) =>
  <ChatSidebar fullWidth={false} activity={activity} page={p} hints={{ activityTitle: "Wildfire" }}
    identity={identity} outline={outline} />;

const settle = () => act(async () => { for (let i = 0; i < 30; i++) await Promise.resolve(); });
const deliver = async () => {
  const docs = [...written, ...backend];
  act(() => {
    messagesCb?.({
      metadata: { fromCache: false },
      docChanges: () => docs,
      forEach: (fn: (d: any) => void) =>
        docs.forEach(d => fn({ id: d.id, data: () => d.data, metadata: { hasPendingWrites: false } })),
    });
  });
  await settle();
};

describe("ChatSidebar receipts on the live transport", () => {
  let phone: MockInteractivePhone;
  let pageVisitId: string;
  const finals = () => written.filter(d => d.data.kind === "receipt" && d.data.status !== "reserved")
    .map(d => `${d.data.component}${d.data.stepId ? `/${d.data.stepId}` : ""} ${d.data.status}`);
  const grant = (component: string, stepId = "") => backend.push({
    id: `a1:${component}:${stepId}:reserved`,
    data: {
      kind: "receipt", sourceMessageId: "a1", component, stepId, status: "reserved", mayPresent: true,
      pageVisitId, activityId: 9, pageId: page1.id,
    },
  });

  // Mounts the panel, sends a message, and has the backend answer it with a reply that needs reservations,
  // granting the reply and then its first directive, so that directive is posted to the interactive.
  const showReply = async (directives: () => object, component: string, stepId = "") => {
    (matchAssistant as jest.Mock).mockResolvedValue(match);
    const result = render(sidebar(page1));
    await settle();
    phone = new MockInteractivePhone();
    addHostedInteractive("wild", phone);
    setHostedSupport("wild", { guidance: true });
    phone.fakeMessage("guidanceTargets", { targets: [{ id: "start", label: "Start", visible: true }] });
    await deliver();
    act(() => { fireEvent.click(screen.getByTestId("chat-launcher")); });
    fireEvent.change(screen.getByTestId("chat-input"), { target: { value: "Where do I start?" } });
    fireEvent.submit(screen.getByTestId("chat-composer"));
    await settle();
    const user = written.find(d => d.data.kind === "user");
    expect(user).toBeDefined();
    pageVisitId = user!.data.pageVisitId;
    backend.push({ id: "a1", data: {
      kind: "assistant", userText: "Look here", sourceMessageId: user!.id, needsReservation: true, ...directives(),
    } });
    await deliver();
    grant("message");
    await deliver();
    expect(finals()).toEqual(["message rendered"]);
    grant(component, stepId);
    await deliver();
    expect(phone.postsOf("showGuidanceStep")).toHaveLength(1);
    return result;
  };

  beforeEach(() => {
    installFakeLocks();
    written.length = 0;
    backend.length = 0;
  });
  afterEach(() => {
    resetInteractiveHostForTests();
    const sink = getChatLogSink();
    if (sink) unregisterChatLogSink(sink);
    removeFakeLocks();
  });

  it("writes stale for a highlight posted but not yet shown when the panel unmounts", async () => {
    const { rerender } = await showReply(() => ({ highlights: [{
      label: "Press Start", interactiveId: "wild", targetId: "start", directiveId: "d1",
      basis: basisOf("wild"), order: 0,
    }] }), "d1");
    rerender(sidebar(page2));
    await settle();
    expect(screen.queryByTestId("chat-launcher")).toBeNull();
    expect(finals()).toEqual(["message rendered", "d1 stale"]);
  });

  it("writes stale for a tour step posted but not yet shown when the panel unmounts", async () => {
    const { rerender } = await showReply(() => ({ tours: [{
      tourId: "t1", basis: basisOf("wild"), order: 0,
      steps: [{ interactiveId: "wild", targetId: "start", text: "Press Start", advance: "button", receiptStepId: "s0" }],
    }] }), "t1", "s0");
    rerender(sidebar(page2));
    await settle();
    expect(screen.queryByTestId("chat-launcher")).toBeNull();
    expect(finals()).toEqual(["message rendered", "t1/s0 stale"]);
  });
});

describe("ChatSidebar and an interactive leaving in the same commit", () => {
  // Stands in for the iframe runtime, which hosts the interactive while mounted.
  const Interactive: React.FC<{ phone: MockInteractivePhone }> = ({ phone }) => {
    useEffect(() => {
      addHostedInteractive("sim", phone);
      setHostedSupport("sim", { aiConversation: true });
      phone.fakeMessage("aiContext", { context: { wind: 1 }, run: { state: "ended", runId: "r1", endReason: "completed" } });
      return () => removeHostedInteractive("sim");
    }, [phone]);
    return null;
  };
  const page = (chatFirst: boolean, phone: MockInteractivePhone) => {
    const chat = sidebar(page1);
    const interactive = <Interactive phone={phone} />;
    return chatFirst ? <>{chat}{interactive}</> : <>{interactive}{chat}</>;
  };

  beforeEach(() => {
    installFakeLocks();
    written.length = 0;
    backend.length = 0;
    (matchAssistant as jest.Mock).mockResolvedValue({ ...match, forwardLogsWhileClosed: true });
  });
  afterEach(() => {
    resetInteractiveHostForTests();
    removeFakeLocks();
  });

  it.each([
    ["the page's content comes first, as in the app", false],
    ["the chat comes first", true],
  ])("writes a queued log with its observation when %s", async (_case, chatFirst) => {
    const { unmount } = render(page(chatFirst, new MockInteractivePhone()));
    await settle();
    expect(screen.getByTestId("chat-launcher")).toBeInTheDocument();
    forwardInteractiveLog({ logData: { action: "SimulationEnded" }, interactiveId: "sim", interactiveUrl: "u" });
    expect(written.filter(d => d.data.kind === "log")).toHaveLength(0);
    unmount();
    await settle();
    const logs = written.filter(d => d.data.kind === "log");
    expect(logs).toHaveLength(1);
    expect(logs[0].data).toMatchObject({ action: "SimulationEnded", runId: "r1" });
    expect(logs[0].data.observation).toMatchObject({ completedRun: true });
    expect(logs[0].data.interactive).toMatchObject({ interactiveId: "sim" });
  });
});
