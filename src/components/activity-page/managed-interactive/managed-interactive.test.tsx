import { Credentials, Resource } from "@concord-consortium/token-service";
import { act, configure, fireEvent, render, screen } from "@testing-library/react";
import React from "react";
import { ManagedInteractive } from "./managed-interactive";
import { EmbeddableType, IMwInteractive } from "../../../types";
import { DefaultTestActivity, DefaultTestPage, DefaultTestSection } from "../../../test-utils/model-for-tests";
import { LaraDataContext } from "../../lara-data-context";
import { IAttachmentUrlRequest } from "@concord-consortium/lara-interactive-api";
import { DynamicTextTester } from "../../../test-utils/dynamic-text";
import { IConfig } from "../../../firebase-db";
import * as interactiveHost from "../../interactive-host/interactive-host";
import { clearAnswerSavesForTests, saveAndSettle } from "../../interactive-host/answer-saves";
import {
  ChatAnswerDoc, ChatAnswerSink, registerChatAnswerSink, unregisterChatAnswerSink,
} from "../../chat/chat-answer-forwarder";

configure({ testIdAttribute: "data-cy" });

const mockRawPortalJWT = "rawPortalJWT";
const mockRawFirebaseJWT = "rawFirebaseJWT";
const mockFirebaseAppName = jest.fn(() => "report-service-dev");
const mockFirebaseJwtRejectMessage = "No JWT for you!";
jest.mock("../../../portal-api", () => (
  {
    ...jest.requireActual("../../../portal-api"),
    firebaseAppName: () => mockFirebaseAppName(),
    getFirebaseJWT: (basePortalUrl: string, rawPortalJWT: string) => {
      if (rawPortalJWT === mockRawPortalJWT) {
        return Promise.resolve([mockRawFirebaseJWT]);
      }
      throw new Error(mockFirebaseJwtRejectMessage);
    }
  }
));

const mockFolderId = "folder-id";
const mockResourceType = "s3Folder";
const mockResourceBucket = "bucket";
const mockResourcePublicPath = "public-path";
const mockResource: Resource = {
    id: mockFolderId,
    name: "folder-name",
    type: mockResourceType,
    description: "description",
    tool: "attachments",
    bucket: mockResourceBucket,
    folder: "folder",
    region: "region",
    publicPath: mockResourcePublicPath,
    publicUrl: "public-url"
};
const mockGetResource = jest.fn((resourceId: string) => {
  const resource = { ...mockResource, id: resourceId };
  return Promise.resolve<Resource>(resource);
});
const mockCreateResource = jest.fn((interactiveId: string) => {
  return Promise.resolve<Resource>(mockResource);
});
const mockAccessKeyId = "access-key-id";
const mockExpiration = new Date();
const mockSecretAccessKey = "secret-access-key";
const mockSessionToken = "session-token";
const mockCredentials: Credentials = {
  accessKeyId: mockAccessKeyId,
  expiration: mockExpiration,
  secretAccessKey: mockSecretAccessKey,
  sessionToken: mockSessionToken
};
const mockGetCredentials = jest.fn(() => mockCredentials);
const mockReadWriteToken = "read-write-token";
const mockGetReadWriteToken = jest.fn(() => mockReadWriteToken);
const mockGetPublicS3Path = jest.fn(() => mockResourcePublicPath);
jest.mock("@concord-consortium/token-service", () => ({
  TokenServiceClient: jest.fn(() => ({
    getResource: mockGetResource,
    createResource: mockCreateResource,
    getCredentials: mockGetCredentials,
    getReadWriteToken: mockGetReadWriteToken,
    getPublicS3Path: mockGetPublicS3Path
  }))
}));

const mockHandleGetAttachmentUrl = jest.fn();
let mockAddInteractive: jest.Mock;
let mockRemoveInteractive: jest.Mock;
let mockCreateChannel: jest.Mock;
let mockSubscribe: jest.Mock;
let mockUnsubscribe: jest.Mock;
let mockPublish: jest.Mock;

jest.mock("@concord-consortium/interactive-api-host", () => {
  // Initialize the mock functions
  mockAddInteractive = jest.fn();
  mockRemoveInteractive = jest.fn();
  mockCreateChannel = jest.fn();
  mockSubscribe = jest.fn();
  mockUnsubscribe = jest.fn();
  mockPublish = jest.fn();

  // Create a mock class that returns an instance with all the methods
  class MockPubSubManager {
    addInteractive = mockAddInteractive;
    removeInteractive = mockRemoveInteractive;
    createChannel = mockCreateChannel;
    subscribe = mockSubscribe;
    unsubscribe = mockUnsubscribe;
    publish = mockPublish;
  }

  class MockJobManager {
    addInteractive = jest.fn();
    removeInteractive = jest.fn();
    onJobUpdate = jest.fn();
  }

  class MockFocusManager {
    transport = {
      send: jest.fn(),
      onMessage: jest.fn(() => jest.fn())
    };
    notifyCapability = jest.fn();
    destroy = jest.fn();
  }

  return {
    ...jest.requireActual("@concord-consortium/interactive-api-host"),
    handleGetAttachmentUrl: (...args: any) => mockHandleGetAttachmentUrl(...args),
    PubSubManager: MockPubSubManager,
    JobManager: MockJobManager,
    FocusManager: MockFocusManager
  };
});

type ErrorCallback = (error: Error) => void;
const mockWatchAnswer = jest.fn((id: string, callback: (answer: any) => void, onError?: ErrorCallback) => callback({ meta: {} }));
const mockGetLegacyLinkedInteractiveInfo = jest.fn();
const mockCreateOrUpdateAnswer = jest.fn();
jest.mock("../../../firebase-db", () => ({
  createOrUpdateAnswer: (...args: any[]) => mockCreateOrUpdateAnswer(...args),
  watchAnswer: (id: string, callback: (answer: any) => void, onError?: ErrorCallback) => mockWatchAnswer(id, callback, onError),
  getLegacyLinkedInteractiveInfo: (...args: any[]) => mockGetLegacyLinkedInteractiveInfo(...args),
  getAnswer: () => { return { answerType: "multiple_choice_answer", selectedChoiceIds: []}; },
  getPortalData: () => undefined,
  getConfiguration: () => ({} as IConfig)
}));

const mockHandleGetFirebaseJWT = jest.fn();
jest.mock("../../../portal-utils", () => ({
  handleGetFirebaseJWT: (...args: any) => mockHandleGetFirebaseJWT(...args)
}));

const mockPost = jest.fn();
const mockListeners: Record<string, (data?: any) => void> = {};
const mockAddListener = jest.fn((message: string, callback: (data?: any) => void) => {
  mockListeners[message] = callback;
});
const dispatchMessageFromChild = (message: string, data: any) => {
  const listener = mockListeners[message];
  listener?.(data);
};
const mockDisconnect = jest.fn();
jest.mock("iframe-phone", () => ({
  ParentEndpoint: jest.fn((targetIframe, afterConnectedCallback) => {
    // setTimeout allows phone initialization to complete
    setTimeout(() => afterConnectedCallback());
    return {
      post: mockPost,
      addListener: mockAddListener,
      removeListener: jest.fn(),
      disconnect: mockDisconnect
    };
  })
}));

const mockSetSupportedFeatures = jest.fn();
const mockSetSendCustomMessage = jest.fn();
const mockSetNavigation = jest.fn();

describe("ManagedInteractive component", () => {
  beforeEach(() => {
    jest.useFakeTimers();
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it("renders component", async () => {
    const sampleEmbeddable: EmbeddableType = {
      name: "mc question",
      url_fragment: null,
      authored_state: "{\"version\":1,\"questionType\":\"multiple_choice\",\"multipleAnswers\":false,\"layout\":\"vertical\",\"choices\":[{\"id\":\"1\",\"content\":\"Choice A\",\"correct\":false},{\"id\":\"2\",\"content\":\"Choice B\",\"correct\":false},{\"id\":\"3\",\"content\":\"Choice C\",\"correct\":false}],\"prompt\":\"<p>Lorem ipsum dolor sit amet, consectetur adipiscing elit, sed do eiusmod tempor incididunt ut labore et dolore magna aliqua. Ut enim ad minim veniam, quis nostrud exercitation ullamco laboris nisi ut aliquip ex ea commodo consequat. Duis aute irure dolor in reprehenderit in voluptate velit esse cillum dolore eu fugiat nulla pariatur. Excepteur sint occaecat cupidatat non proident, sunt in culpa qui officia deserunt mollit anim id est laborum.</p>\",\"hint\":\"<p>this is a hint</p>\"}",
      is_hidden: false,
      is_half_width: true,
      show_in_featured_question_report: true,
      inherit_aspect_ratio_method: true,
      custom_aspect_ratio_method: "DEFAULT",
      inherit_native_width: true,
      custom_native_width: 576,
      inherit_native_height: true,
      custom_native_height: 435,
      inherit_click_to_play: true,
      custom_click_to_play: false,
      inherit_full_window: true,
      custom_full_window: false,
      inherit_click_to_play_prompt: true,
      custom_click_to_play_prompt: null,
      inherit_image_url: true,
      custom_image_url: null,
      library_interactive: {
        hash: "af5d1860b2d4a037ae01e3d86931a30886fcb42d",
        data: {
          aspect_ratio_method: "DEFAULT",
          authoring_guidance: "",
          base_url: "https://models-resources.concord.org/question-interactives/branch/master/multiple-choice/",
          click_to_play: false,
          click_to_play_prompt: null,
          description: "A basic multiple choice interactive. This is pointing to the master branch and is in development so it shouldn't be used by real activities. \r\n",
          enable_learner_state: true,
          full_window: false,
          has_report_url: false,
          image_url: null,
          name: "Multiple Choice (master)",
          native_height: 435,
          native_width: 576,
          no_snapshots: false,
          show_delete_data_button: false,
          thumbnail_url: "",
          customizable: true,
          authorable: true
        }
      },
      type: "ManagedInteractive",
      ref_id: "314-ManagedInteractive"
    };

    render(<DynamicTextTester><ManagedInteractive
              embeddable={sampleEmbeddable}
              questionNumber={1}
              setSupportedFeatures={mockSetSupportedFeatures}
              setSendCustomMessage={mockSetSendCustomMessage}
              setNavigation={mockSetNavigation}
              showQuestionPrefix={true}
              />
           </DynamicTextTester>);
    expect(screen.getByTestId("managed-interactive")).toBeInTheDocument();
    // allow initialization to complete
    jest.runAllTimers();

    act(() => {
      dispatchMessageFromChild("hint", "new-hint");
    });

    act(() => {
      dispatchMessageFromChild("supportedFeatures", { features: {} });
    });
    expect(mockSetSupportedFeatures).toHaveBeenCalled();

    act(() => {
      dispatchMessageFromChild("getFirebaseJWT", {});
    });
    expect(mockHandleGetFirebaseJWT).toHaveBeenCalled();

    act(() => {
      dispatchMessageFromChild("navigation", {});
    });
    expect(mockSetNavigation).toHaveBeenCalled();

    await act(async () => {
      const writeAttachmentRequest: IAttachmentUrlRequest = {
        requestId: 1,
        name: "attachment-name",
        operation: "write"
      };
      dispatchMessageFromChild("getAttachmentUrl", writeAttachmentRequest);
    });
    expect(mockHandleGetAttachmentUrl).toHaveBeenCalled();

    const noteActivity = jest.spyOn(interactiveHost, "noteInteractiveActivity");
    act(() => {
      dispatchMessageFromChild("log", { action: "run started", data: {} });
    });
    expect(noteActivity).toHaveBeenCalledWith("314-ManagedInteractive");
    noteActivity.mockRestore();
  });

  it("renders component with an interactive that is linked to another interactive", async () => {
    const sampleLinkedEmbeddable: EmbeddableType = {
      name: "mc question linked",
      url_fragment: null,
      authored_state: "{\"version\":1,\"questionType\":\"multiple_choice\",\"multipleAnswers\":false,\"layout\":\"vertical\",\"choices\":[{\"id\":\"1\",\"content\":\"Choice A\",\"correct\":false},{\"id\":\"2\",\"content\":\"Choice B\",\"correct\":false},{\"id\":\"3\",\"content\":\"Choice C\",\"correct\":false}],\"prompt\":\"<p>Lorem ipsum dolor sit amet, consectetur adipiscing elit, sed do eiusmod tempor incididunt ut labore et dolore magna aliqua. Ut enim ad minim veniam, quis nostrud exercitation ullamco laboris nisi ut aliquip ex ea commodo consequat. Duis aute irure dolor in reprehenderit in voluptate velit esse cillum dolore eu fugiat nulla pariatur. Excepteur sint occaecat cupidatat non proident, sunt in culpa qui officia deserunt mollit anim id est laborum.</p>\",\"hint\":\"<p>this is a hint</p>\"}",
      is_hidden: false,
      is_half_width: true,
      show_in_featured_question_report: true,
      inherit_aspect_ratio_method: true,
      custom_aspect_ratio_method: "DEFAULT",
      inherit_native_width: true,
      custom_native_width: 576,
      inherit_native_height: true,
      custom_native_height: 435,
      inherit_click_to_play: true,
      custom_click_to_play: false,
      inherit_full_window: true,
      custom_full_window: false,
      inherit_click_to_play_prompt: true,
      custom_click_to_play_prompt: null,
      inherit_image_url: true,
      custom_image_url: null,
      library_interactive: {
        hash: "af5d1860b2d4a037ae01e3d86931a30886fcb42d",
        data: {
          aspect_ratio_method: "DEFAULT",
          authoring_guidance: "",
          base_url: "https://models-resources.concord.org/question-interactives/branch/master/multiple-choice/",
          click_to_play: false,
          click_to_play_prompt: null,
          description: "A basic multiple choice interactive. This is pointing to the master branch and is in development so it shouldn't be used by real activities. \r\n",
          enable_learner_state: true,
          full_window: false,
          has_report_url: false,
          image_url: null,
          name: "Multiple Choice (master)",
          native_height: 435,
          native_width: 576,
          no_snapshots: false,
          show_delete_data_button: false,
          thumbnail_url: "",
          customizable: true,
          authorable: true
        }
      },
      type: "ManagedInteractive",
      ref_id: "315-ManagedInteractive",
      linked_interactives: [
        {
          ref_id: "314-ManagedInteractive",
          label: "mc question"
        }
      ]
    };

    render(<DynamicTextTester><ManagedInteractive
              embeddable={sampleLinkedEmbeddable}
              questionNumber={1}
              setSupportedFeatures={mockSetSupportedFeatures}
              setSendCustomMessage={mockSetSendCustomMessage}
              setNavigation={mockSetNavigation}
              showQuestionPrefix={true}
              />
           </DynamicTextTester>);
    expect(screen.getByTestId("managed-interactive")).toBeInTheDocument();
    expect(screen.queryByTestId("click-to-play")).toBeNull();
    // allow initialization to complete
    jest.runAllTimers();

    act(() => {
      dispatchMessageFromChild("getFirebaseJWT", {});
    });
    expect(mockHandleGetFirebaseJWT).toHaveBeenCalled();

    await act(async () => {
      const writeAttachmentRequest: IAttachmentUrlRequest = {
        requestId: 2,
        interactiveId: "314-ManagedInteractive",
        name: "attachment-name",
        operation: "write"
      };
      dispatchMessageFromChild("getAttachmentUrl", writeAttachmentRequest);
    });
    expect(mockHandleGetAttachmentUrl).toHaveBeenCalled();
  });


  it("renders click to play over the component for normal interactives", async () => {

    const sampleEmbeddable: IMwInteractive = {
      type: "MwInteractive",
      name: "normal test interactive",
      is_hidden: false,
      ref_id: "test",
      click_to_play: true,
      click_to_play_prompt: "Click here to play!!!",
      image_url: "https://example.com/click-here-to-play.png",
    };

    render(<DynamicTextTester><ManagedInteractive
              embeddable={sampleEmbeddable}
              questionNumber={1}
              setSupportedFeatures={mockSetSupportedFeatures}
              setSendCustomMessage={mockSetSendCustomMessage}
              setNavigation={mockSetNavigation}
              showQuestionPrefix={true}
              />
           </DynamicTextTester>);
    expect(screen.getByTestId("click-to-play")).toBeInTheDocument();
    expect(screen.getByTestId("click-to-play").innerHTML).toBe(`<img src="https://example.com/click-here-to-play.png"><div>Click here to play!!!</div>`);

    // allow initialization to complete
    jest.runAllTimers();
  });

  it("renders click to play over the component for library interactives", async () => {
    const sampleEmbeddable: EmbeddableType = {
      name: "mc question",
      url_fragment: null,
      authored_state: "{\"version\":1,\"questionType\":\"multiple_choice\",\"multipleAnswers\":false,\"layout\":\"vertical\",\"choices\":[{\"id\":\"1\",\"content\":\"Choice A\",\"correct\":false},{\"id\":\"2\",\"content\":\"Choice B\",\"correct\":false},{\"id\":\"3\",\"content\":\"Choice C\",\"correct\":false}],\"prompt\":\"<p>Lorem ipsum dolor sit amet, consectetur adipiscing elit, sed do eiusmod tempor incididunt ut labore et dolore magna aliqua. Ut enim ad minim veniam, quis nostrud exercitation ullamco laboris nisi ut aliquip ex ea commodo consequat. Duis aute irure dolor in reprehenderit in voluptate velit esse cillum dolore eu fugiat nulla pariatur. Excepteur sint occaecat cupidatat non proident, sunt in culpa qui officia deserunt mollit anim id est laborum.</p>\",\"hint\":\"<p>this is a hint</p>\"}",
      is_hidden: false,
      is_half_width: true,
      show_in_featured_question_report: true,
      inherit_aspect_ratio_method: true,
      custom_aspect_ratio_method: "DEFAULT",
      inherit_native_width: true,
      custom_native_width: 576,
      inherit_native_height: true,
      custom_native_height: 435,
      inherit_click_to_play: true,
      custom_click_to_play: false,
      inherit_full_window: true,
      custom_full_window: false,
      inherit_click_to_play_prompt: true,
      custom_click_to_play_prompt: null,
      inherit_image_url: true,
      custom_image_url: null,
      library_interactive: {
        hash: "af5d1860b2d4a037ae01e3d86931a30886fcb42d",
        data: {
          aspect_ratio_method: "DEFAULT",
          authoring_guidance: "",
          base_url: "https://models-resources.concord.org/question-interactives/branch/master/multiple-choice/",
          click_to_play: true,
          click_to_play_prompt: "Click here to play!!!",
          description: "A basic multiple choice interactive. This is pointing to the master branch and is in development so it shouldn't be used by real activities. \r\n",
          enable_learner_state: true,
          full_window: false,
          has_report_url: false,
          image_url: "https://example.com/click-here-to-play.png",
          name: "Multiple Choice (master)",
          native_height: 435,
          native_width: 576,
          no_snapshots: false,
          show_delete_data_button: false,
          thumbnail_url: "",
          customizable: true,
          authorable: true
        }
      },
      type: "ManagedInteractive",
      ref_id: "314-ManagedInteractive"
    };

    render(<DynamicTextTester><ManagedInteractive
              embeddable={sampleEmbeddable}
              questionNumber={1}
              setSupportedFeatures={mockSetSupportedFeatures}
              setSendCustomMessage={mockSetSendCustomMessage}
              setNavigation={mockSetNavigation}
              showQuestionPrefix={true}
              />
           </DynamicTextTester>);
    expect(screen.getByTestId("click-to-play")).toBeInTheDocument();
    expect(screen.getByTestId("click-to-play").innerHTML).toBe(`<img src="https://example.com/click-here-to-play.png"><div>Click here to play!!!</div>`);

    // allow initialization to complete
    jest.runAllTimers();
  });

  describe("closing a dialog", () => {
    const renderWithDialog = async (dialogUrl: string, disabled = false) => {
      const sampleEmbeddable: IMwInteractive = {
        type: "MwInteractive",
        name: "interactive that opens a dialog",
        is_hidden: false,
        ref_id: "dialog-close-test",
        url: "https://models-resources.concord.org/interactive/index.html",
      };
      render(<DynamicTextTester><ManagedInteractive
                embeddable={sampleEmbeddable}
                questionNumber={1}
                setSupportedFeatures={mockSetSupportedFeatures}
                setSendCustomMessage={mockSetSendCustomMessage}
                setNavigation={mockSetNavigation}
                showQuestionPrefix={true}
                disabled={disabled}
                />
             </DynamicTextTester>);
      jest.runAllTimers();
      act(() => {
        dispatchMessageFromChild("showModal", { type: "dialog", url: dialogUrl });
      });
      jest.runAllTimers();
      expect(screen.getByTestId("dialog-overlay-close")).toBeInTheDocument();
    };

    const clickCloseAndSettle = async () => {
      act(() => {
        fireEvent.click(screen.getByTestId("dialog-overlay-close"));
      });
      // the close waits on the state request, which settles as a microtask
      await act(async () => { await Promise.resolve(); });
    };

    it("keeps a disabled question's interactive inert inside a dialog it opens", async () => {
      const dialogRuntime = () => document.querySelector('.dialog-overlay [data-cy="iframe-runtime"]');
      await renderWithDialog("https://models-resources.concord.org/interactive/index.html", true);
      expect(dialogRuntime()?.hasAttribute("inert")).toBe(true);
    });

    it("leaves the dialog's interactive usable when the question is not disabled", async () => {
      await renderWithDialog("https://models-resources.concord.org/interactive/index.html");
      expect(document.querySelector('.dialog-overlay [data-cy="iframe-runtime"]')?.hasAttribute("inert")).toBe(false);
    });

    it("closes a dialog whose interactive could not be loaded", async () => {
      // Such an interactive has no iframe-phone connection, so nothing will ever answer the
      // state request the close asks for. The dialog still has to let the learner out.
      await renderWithDialog("javascript:alert(1)");
      await clickCloseAndSettle();
      expect(screen.queryByTestId("dialog-overlay-close")).toBeNull();
    });

    it("closes a dialog whose interactive answers nochange", async () => {
      // "nochange" is a LARA reply that carries no state, so nothing is saved, but the state
      // request is still answered and the dialog must close on it.
      await renderWithDialog("https://models-resources.concord.org/interactive/index.html");
      act(() => {
        fireEvent.click(screen.getByTestId("dialog-overlay-close"));
      });
      act(() => {
        dispatchMessageFromChild("interactiveState", "nochange");
      });
      await act(async () => { await Promise.resolve(); });
      expect(screen.queryByTestId("dialog-overlay-close")).toBeNull();
    });
  });

  describe("question gate events", () => {
    const gate: IMwInteractive = {
      type: "MwInteractive",
      name: "gate",
      is_hidden: false,
      ref_id: "gate-test",
      url: "https://models-resources.concord.org/interactive/index.html",
      enable_learner_state: true
    };
    const renderGate = (onQuestionGateEvent: jest.Mock) =>
      render(<DynamicTextTester><ManagedInteractive
                embeddable={gate}
                questionNumber={1}
                setSupportedFeatures={mockSetSupportedFeatures}
                setSendCustomMessage={mockSetSendCustomMessage}
                setNavigation={mockSetNavigation}
                showQuestionPrefix={true}
                onQuestionGateEvent={onQuestionGateEvent}
                />
             </DynamicTextTester>);
    const connect = () => act(() => { jest.advanceTimersByTime(0); });

    afterEach(() => {
      mockWatchAnswer.mockClear();
      mockGetLegacyLinkedInteractiveInfo.mockReset();
    });

    it("reaches the inline runtime", () => {
      const onQuestionGateEvent = jest.fn();
      renderGate(onQuestionGateEvent);
      connect();
      act(() => { dispatchMessageFromChild("unlockQuestions", {}); });
      expect(onQuestionGateEvent.mock.calls).toEqual([[{ type: "unlocked", restored: false }]]);
    });

    it("reaches the runtime in a dialog the interactive opens", () => {
      const onQuestionGateEvent = jest.fn();
      renderGate(onQuestionGateEvent);
      connect();
      act(() => { dispatchMessageFromChild("showModal", { type: "dialog", url: gate.url }); });
      connect();
      expect(document.querySelector('.dialog-overlay [data-cy="iframe-runtime"]')).not.toBeNull();
      act(() => { dispatchMessageFromChild("unlockQuestions", { restored: true }); });
      expect(onQuestionGateEvent.mock.calls).toEqual([[{ type: "unlocked", restored: true }]]);
    });

    it("reports its state as unavailable when the saved state cannot be watched", () => {
      const warn = jest.spyOn(console, "warn").mockImplementation(() => undefined);
      let fail: ErrorCallback | undefined;
      mockWatchAnswer.mockImplementationOnce((id, callback, onError) => { fail = onError; });
      const onQuestionGateEvent = jest.fn();
      renderGate(onQuestionGateEvent);
      act(() => fail?.(new Error("permission-denied")));
      expect(onQuestionGateEvent.mock.calls).toEqual([[{ type: "stateUnavailable" }]]);
      expect(screen.getByText("Loading...")).toBeInTheDocument();
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("gate-test"));
      warn.mockRestore();
    });

    it("reports its state as unavailable when the legacy linked state cannot be read", () => {
      const warn = jest.spyOn(console, "warn").mockImplementation(() => undefined);
      const linkedGate: IMwInteractive = { ...gate, linked_interactive: { ref_id: "source" } };
      const source: IMwInteractive = { ...gate, ref_id: "source" };
      const activity = {
        ...DefaultTestActivity, pages: [{ ...DefaultTestPage, sections: [{ ...DefaultTestSection, embeddables: [source, linkedGate] }] }]
      };
      let fail: ErrorCallback | undefined;
      mockGetLegacyLinkedInteractiveInfo.mockImplementation((refId, laraData, callback, onError) => { fail = onError; });
      const onQuestionGateEvent = jest.fn();
      render(<LaraDataContext.Provider value={{ activity }}>
               <DynamicTextTester><ManagedInteractive
                 embeddable={linkedGate}
                 questionNumber={1}
                 setSupportedFeatures={mockSetSupportedFeatures}
                 setSendCustomMessage={mockSetSendCustomMessage}
                 setNavigation={mockSetNavigation}
                 showQuestionPrefix={true}
                 onQuestionGateEvent={onQuestionGateEvent}
                 />
               </DynamicTextTester>
             </LaraDataContext.Provider>);
      act(() => fail?.(new Error("permission-denied")));
      expect(onQuestionGateEvent.mock.calls).toEqual([[{ type: "stateUnavailable" }]]);
      expect(screen.getByText("Loading...")).toBeInTheDocument();
      warn.mockRestore();
    });
  });

  describe("the save before a turn", () => {
    const question: IMwInteractive = {
      type: "MwInteractive",
      name: "saved question",
      is_hidden: false,
      ref_id: "save-test",
      url: "https://models-resources.concord.org/interactive/index.html",
      enable_learner_state: true
    };
    const renderQuestion = (embeddable: IMwInteractive = question) => {
      const result = render(
        <DynamicTextTester>
          <ManagedInteractive
            embeddable={embeddable}
            questionNumber={1}
            setSupportedFeatures={mockSetSupportedFeatures}
            setSendCustomMessage={mockSetSendCustomMessage}
            setNavigation={mockSetNavigation}
            showQuestionPrefix={true}
          />
        </DynamicTextTester>
      );
      act(() => { jest.advanceTimersByTime(0); });
      return result;
    };
    const stateRequests = () => mockPost.mock.calls.filter(([type]) => type === "getInteractiveState");
    const settleUnanswered = async () => {
      const wait = saveAndSettle(2000);
      expect(stateRequests()).toHaveLength(0);
      await wait;
    };

    beforeEach(() => mockPost.mockClear());
    afterEach(() => {
      mockCreateOrUpdateAnswer.mockReset();
      clearAnswerSavesForTests();
    });

    it("asks the interactive to save, and waits for the answer write its state starts", async () => {
      let commit: () => void = () => undefined;
      mockCreateOrUpdateAnswer.mockReturnValue(new Promise<void>(resolve => { commit = resolve; }));
      renderQuestion();
      let done = false;
      void saveAndSettle(2000).then(() => { done = true; });
      expect(stateRequests()).toHaveLength(1);
      act(() => { dispatchMessageFromChild("interactiveState", { answer: "saved" }); });
      expect(mockCreateOrUpdateAnswer).toHaveBeenCalledTimes(1);
      await act(async () => { await jest.advanceTimersByTimeAsync(0); });
      expect(done).toBe(false);
      commit();
      await act(async () => { await jest.advanceTimersByTimeAsync(0); });
      expect(done).toBe(true);
    });

    describe("with a conversation taking answers", () => {
      const written: ChatAnswerDoc[] = [];
      const sink: ChatAnswerSink = {
        writeAnswer: async (doc: ChatAnswerDoc) => { written.push(doc); },
        currentPageId: () => 2000,
        currentPageVisitId: () => "visit-1",
      };
      beforeEach(() => {
        written.length = 0;
        registerChatAnswerSink(sink);
      });
      afterEach(() => unregisterChatAnswerSink(sink));

      it("passes the answer write a callback that writes the answer doc", () => {
        renderQuestion();
        act(() => { dispatchMessageFromChild("interactiveState", { answerType: "open_response_answer", answerText: "light" }); });
        expect(mockCreateOrUpdateAnswer).toHaveBeenCalledTimes(1);
        const afterCommitIssued = mockCreateOrUpdateAnswer.mock.calls[0][2];
        expect(written).toHaveLength(0);
        afterCommitIssued();
        expect(written).toEqual([{ refId: "save-test", pageId: 2000, pageVisitId: "visit-1", answerText: "light", cleared: false }]);
      });

      it.each([
        ["choice ids that are not an array", { answerType: "multiple_choice_answer", selectedChoiceIds: "c1" }],
        ["image answer text that is not a string", { answerType: "image_question_answer", answerText: 5 }],
      ])("still saves an answer with %s", (_case, state) => {
        const warn = jest.spyOn(console, "warn").mockImplementation(() => undefined);
        renderQuestion();
        act(() => { dispatchMessageFromChild("interactiveState", state); });
        expect(mockCreateOrUpdateAnswer).toHaveBeenCalledTimes(1);
        warn.mockRestore();
      });

      it("writes a cleared answer doc when Clear & start over resets a saved answer", () => {
        mockWatchAnswer.mockImplementationOnce((id, callback) =>
          callback({ meta: { type: "open_response_answer", answer: "light" }, interactiveState: { answerText: "light" } }));
        const confirm = jest.spyOn(window, "confirm").mockReturnValue(true);
        renderQuestion({ ...question, show_delete_data_button: true });
        act(() => { screen.getByTestId("reset-button").click(); });
        expect(mockCreateOrUpdateAnswer).toHaveBeenCalledTimes(1);
        mockCreateOrUpdateAnswer.mock.calls[0][2]();
        expect(written).toEqual([{ refId: "save-test", pageId: 2000, pageVisitId: "visit-1", cleared: true }]);
        confirm.mockRestore();
      });

      it("writes an open response with a recording and no text as audio", () => {
        renderQuestion({ ...question, authored_state: JSON.stringify({ questionType: "open_response" }) });
        act(() => {
          dispatchMessageFromChild("interactiveState",
            { answerType: "open_response_answer", answerText: "", audioFile: "audio-1.mp3" });
        });
        mockCreateOrUpdateAnswer.mock.calls[0][2]();
        expect(written).toEqual([{ refId: "save-test", pageId: 2000, pageVisitId: "visit-1", answerText: "(audio, no text)", cleared: false }]);
      });

      it("writes a recording saved before the question has any state as audio", async () => {
        mockWatchAnswer.mockImplementationOnce((id, callback) => callback(undefined));
        renderQuestion({ ...question, authored_state: JSON.stringify({ questionType: "open_response" }) });
        await act(async () => {
          dispatchMessageFromChild("getAttachmentUrl", { requestId: 1, name: "audio-1.mp3", operation: "write" });
        });
        const { writeOptions } = mockHandleGetAttachmentUrl.mock.calls[mockHandleGetAttachmentUrl.mock.calls.length - 1][0];
        writeOptions.onAnswerMetaUpdate({ attachments: { "audio-1.mp3": { publicPath: "p", folder: {}, contentType: "audio/mpeg" } } });
        expect(mockCreateOrUpdateAnswer).toHaveBeenCalledTimes(1);
        expect(mockCreateOrUpdateAnswer.mock.calls[0][0]).toMatchObject({ type: "interactive_state", question_type: "open_response" });
        mockCreateOrUpdateAnswer.mock.calls[0][2]();
        expect(written).toEqual([{ refId: "save-test", pageId: 2000, pageVisitId: "visit-1", answerText: "(audio, no text)", cleared: false }]);
      });

      it("still saves the answer when preparing its answer doc throws", () => {
        const warn = jest.spyOn(console, "warn").mockImplementation(() => undefined);
        const failing: ChatAnswerSink = { ...sink, currentPageVisitId: () => { throw new Error("no visit"); } };
        registerChatAnswerSink(failing);
        renderQuestion();
        act(() => { dispatchMessageFromChild("interactiveState", { answerType: "open_response_answer", answerText: "x" }); });
        expect(mockCreateOrUpdateAnswer).toHaveBeenCalledTimes(1);
        expect(mockCreateOrUpdateAnswer.mock.calls[0][2]).toBeUndefined();
        expect(warn).toHaveBeenCalledWith("[chat] answer doc not prepared:", "no visit");
        unregisterChatAnswerSink(failing);
        warn.mockRestore();
      });

      it("passes no callback for an interactive's own state", () => {
        renderQuestion();
        act(() => { dispatchMessageFromChild("interactiveState", { answer: "saved" }); });
        expect(mockCreateOrUpdateAnswer).toHaveBeenCalledTimes(1);
        expect(mockCreateOrUpdateAnswer.mock.calls[0][2]).toBeUndefined();
      });
    });

    it("asks nothing of an interactive that saves no answers", async () => {
      renderQuestion({ ...question, enable_learner_state: false });
      await settleUnanswered();
    });

    it("asks nothing of an interactive that has unmounted", async () => {
      const { unmount } = renderQuestion();
      unmount();
      await settleUnanswered();
    });
  });

  it("returns focus to the hint trigger when the hint is closed via the close button", async () => {
    const sampleEmbeddable: IMwInteractive = {
      type: "MwInteractive",
      name: "interactive with a hint",
      is_hidden: false,
      ref_id: "hint-focus-test",
      // the hint arrives over the iframe-phone connection, which is only made for an
      // interactive whose url the browser can load
      url: "https://models-resources.concord.org/interactive/index.html",
    };

    render(<DynamicTextTester><ManagedInteractive
              embeddable={sampleEmbeddable}
              questionNumber={1}
              setSupportedFeatures={mockSetSupportedFeatures}
              setSendCustomMessage={mockSetSendCustomMessage}
              setNavigation={mockSetNavigation}
              showQuestionPrefix={true}
              />
           </DynamicTextTester>);
    // allow initialization to complete
    jest.runAllTimers();

    // the interactive reports a hint, which surfaces the "?" trigger and hint panel
    act(() => {
      dispatchMessageFromChild("hint", { text: "<p>this is a hint</p>" });
    });

    const openHint = screen.getByTestId("open-hint");
    act(() => {
      fireEvent.click(openHint);
    });

    act(() => {
      fireEvent.click(screen.getByTestId("close-hint"));
    });

    // focus should return to the "?" trigger rather than falling back to <body>
    expect(document.activeElement).toBe(screen.getByTestId("open-hint"));
  });

});
