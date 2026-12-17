import { IRuntimeMetadata } from "@concord-consortium/lara-interactive-api";
import { setPortalData, setAnonymousPortalData, createOrUpdateAnswer, initializeDB, signInWithToken, setLearnerPluginState, getLearnerPluginStateDocId, getLearnerPluginState, getLegacyLinkedRefIds, getLegacyLinkedInteractiveInfo, utcString, getApRun, createOrUpdateApRun, watchActivityLevelFeedback, watchQuestionLevelFeedback, chatParentPath, getChatParentRef, getChatMessagesRef, callMatchAssistant } from "./firebase-db";
import { DefaultManagedInteractive, DefaultTestActivity, DefaultTestPage, DefaultTestSection } from "./test-utils/model-for-tests";
import { getAnswerWithMetadata, LegacyLinkedRefMap } from "./utilities/embeddable-utils";
import { IExportableAnswerMetadata } from "./types";
import firebase from "firebase/compat/app";
import { RawClassInfo } from "./portal-api";
import "firebase/compat/firestore";
import { IAnonymousPortalData, IPortalData } from "./portal-types";
describe("Firestore", () => {

  let appMock: any;
  let signInWithCustomTokenMock: any;
  let signOutMock: any;

  beforeEach(async () => {
    const docResult = {
      get: jest.fn(() => new Promise<any>((resolve) => resolve(docMock))),
      set: jest.fn(() => new Promise<void>((resolve) => resolve())),
      onSnapshot: jest.fn(),
      exists: false,
    };
    const docMock: any = jest.fn(() => docResult);
    const collectionResult: any = {
      onSnapshot: jest.fn(),
      where: jest.fn(() => collectionResult),
      doc: docMock
    };
    const collectionMock: any = jest.fn(() => collectionResult);

    const batchResult = {
      set: jest.fn(),
      commit: jest.fn(() => new Promise<void>((resolve) => resolve()))
    };
    const batchMock: any = jest.fn(() => batchResult);

    signInWithCustomTokenMock = jest.fn();
    signOutMock = jest.fn(() => new Promise<void>((resolve) => resolve()));
    appMock = {
      firestore: jest.fn(() => ({
        doc: docMock,
        collection: collectionMock,
        settings: jest.fn(),
        batch: batchMock
      })),
      auth: jest.fn(() => ({
        signInWithCustomToken: signInWithCustomTokenMock,
        signOut: signOutMock
      }))
    };
    jest.spyOn(firebase, "initializeApp").mockImplementation(jest.fn(() => appMock));

    await initializeDB({name: "report-service-dev", preview: false});
  });

  it("builds the chat refs on the conversation path", () => {
    const path = { kind: "learner" as const, source: "learn.concord.org", uid: "uid-1", offeringId: "123" };
    getChatParentRef(path);
    expect(appMock.firestore().doc).toHaveBeenCalledWith("sources/learn.concord.org/chats/uid-1/offerings/123");
    getChatMessagesRef(path);
    expect(appMock.firestore().collection)
      .toHaveBeenCalledWith("sources/learn.concord.org/chats/uid-1/offerings/123/messages");
  });

  it("calls signout when signing in", async () => {
    await signInWithToken("test");
    expect(signOutMock).toHaveBeenCalled();
    expect(signInWithCustomTokenMock).toHaveBeenCalledWith("test");
  });

  it("does nothing in the absence of metadata", () => {
    const embeddable = {
      ...DefaultManagedInteractive,
      authored_state: `{"version":1,"questionType":"open_response","prompt":"<p>Write something:</p>"}`,
      ref_id: "123-ManagedInteractive"
    };

    const interactiveState: IRuntimeMetadata = {
      answerType: "open_response_answer",
      answerText: "test"
    };

    const exportableAnswer = getAnswerWithMetadata(interactiveState, embeddable) as IExportableAnswerMetadata;

    createOrUpdateAnswer(exportableAnswer);

    expect(appMock.firestore().doc().set).not.toHaveBeenCalled();
  });

  it("creates answers with the correct metadata for authenticated users", async () => {
    setPortalData({
      type: "authenticated",
      contextId: "context-id",
      database: {
        appName: "report-service-dev",
        sourceKey: "localhost",
        rawFirebaseJWT: "abc"
      },
      offering: {
        id: 1,
        activityUrl: "http://example/activities/1",
        rubricUrl: "",
        locked: false
      },
      platformId: "https://example",
      platformUserId: "1",
      resourceLinkId: "2",
      resourceUrl: "http://example/resource",
      toolId: "activity-player.concord.org",
      userType: "learner",
      runRemoteEndpoint: "https://example.com/learner/1234",
      rawClassInfo: {} as RawClassInfo,
      collaboratorsDataUrl: "https://example.com/collaborations/1234",
    });

    const embeddable = {
      ...DefaultManagedInteractive,
      authored_state: `{"version":1,"questionType":"open_response","prompt":"<p>Write something:</p>"}`,
      ref_id: "123-ManagedInteractive"
    };

    const interactiveState: IRuntimeMetadata = {
      answerType: "open_response_answer",
      answerText: "test"
    };
    const shouldWatchAnswer = true;
    const exportableAnswer = shouldWatchAnswer && getAnswerWithMetadata(interactiveState, embeddable) as IExportableAnswerMetadata;

    await createOrUpdateAnswer(exportableAnswer);

    const authenticatedAnswer = {
      version: 1,
      created: utcString(),
      answer: "test",
      answer_text: "test",
      context_id: "context-id",
      id: exportableAnswer.id,
      platform_id: "https://example",
      platform_user_id: "1",
      question_id: "managed_interactive_123",
      question_type: "open_response",
      remote_endpoint: "https://example.com/learner/1234",
      report_state: "{\"mode\":\"report\",\"authoredState\":\"{\\\"version\\\":1,\\\"questionType\\\":\\\"open_response\\\",\\\"prompt\\\":\\\"<p>Write something:</p>\\\"}\",\"interactiveState\":\"{\\\"answerType\\\":\\\"open_response_answer\\\",\\\"answerText\\\":\\\"test\\\"}\",\"interactive\":{\"id\":\"managed_interactive_123\",\"name\":\"\"},\"version\":1}",
      resource_link_id: "2",
      resource_url: "http://example/resource",
      run_key: "",
      source_key: "localhost",
      submitted: null,
      tool_id: "activity-player.concord.org",
      type: "open_response_answer",
      collaborators_data_url: "https://example.com/collaborations/1234",
      collaboration_owner_id: "1"
    };

    expect(appMock.firestore().doc).toHaveBeenCalledWith(`sources/localhost/answers/${exportableAnswer.id}`);
    expect(appMock.firestore().batch).toHaveBeenCalled();
    expect(appMock.firestore().batch().set).toHaveBeenCalledTimes(1);
    expect(appMock.firestore().batch().set).toHaveBeenCalledWith(expect.anything(), authenticatedAnswer, {merge: true});


    // clear the batch set mock and test with a second call to createOrUpdateAnswer with the interactive state history id set
    const setMock = appMock.firestore().batch().set;
    setMock.mockClear();
    authenticatedAnswer.created = utcString();
    await createOrUpdateAnswer(exportableAnswer, "test-history-id");
    expect(appMock.firestore().batch().set).toHaveBeenCalledTimes(3);

    // first call is for the answer, that we've already tested above
    // second call is creation of interactive state history record
    expect(setMock.mock.calls[1][1]).toEqual({
      answer_id: exportableAnswer.id,
      context_id: "context-id",
      created_at: {_delegate: {_methodName: "FieldValue.serverTimestamp"}},
      id: "test-history-id",
      platform_id: "https://example",
      platform_user_id: "1",
      question_id: "managed_interactive_123",
      resource_link_id: "2",
      run_key: "",
      state_type: "full",
      type: "authenticated"
    });
    // third call is setting the interactive state history state
    expect(setMock.mock.calls[2][1]).toEqual({...authenticatedAnswer, interactive_state_history_id: "test-history-id"});
  });

  it("creates answers with the correct metadata for an anonymous user", async () => {
    setAnonymousPortalData({
      type: "anonymous",
      database: {
        appName: "report-service-dev",
        sourceKey: "localhost"
      },
      resourceUrl: "http://example/resource",
      toolId: "activity-player.concord.org",
      toolUserId: "anonymous",
      userType: "learner",
      runKey: "fake-run-key"
    });

    const embeddable = {
      ...DefaultManagedInteractive,
      authored_state: `{"version":1,"questionType":"open_response","prompt":"<p>Write something:</p>"}`,
      ref_id: "123-ManagedInteractive"
    };

    const interactiveState: IRuntimeMetadata = {
      answerType: "open_response_answer",
      answerText: "anonymous test"
    };

    const exportableAnswer = getAnswerWithMetadata(interactiveState, embeddable) as IExportableAnswerMetadata;

    await createOrUpdateAnswer(exportableAnswer);

    const anonymousAnswer = {
      version: 1,
      created: utcString(),
      answer: "anonymous test",
      answer_text: "anonymous test",
      id: exportableAnswer.id,
      platform_user_id: "fake-run-key",
      question_id: "managed_interactive_123",
      question_type: "open_response",
      report_state: "{\"mode\":\"report\",\"authoredState\":\"{\\\"version\\\":1,\\\"questionType\\\":\\\"open_response\\\",\\\"prompt\\\":\\\"<p>Write something:</p>\\\"}\",\"interactiveState\":\"{\\\"answerType\\\":\\\"open_response_answer\\\",\\\"answerText\\\":\\\"anonymous test\\\"}\",\"interactive\":{\"id\":\"managed_interactive_123\",\"name\":\"\"},\"version\":1}",
      resource_url: "http://example/resource",
      run_key: "fake-run-key",
      source_key: "localhost",
      submitted: null,
      tool_id: "activity-player.concord.org",
      tool_user_id: "anonymous",
      type: "open_response_answer"
    };

    expect(appMock.firestore().doc).toHaveBeenCalledWith(`sources/localhost/answers/${exportableAnswer.id}`);
    expect(appMock.firestore().batch).toHaveBeenCalled();
    expect(appMock.firestore().batch().set).toHaveBeenCalledTimes(1);
    expect(appMock.firestore().batch().set).toHaveBeenCalledWith(expect.anything(), anonymousAnswer, {merge: true});

    // clear the batch set mock and test with a second call to createOrUpdateAnswer with the interactive state history id set
    const setMock = appMock.firestore().batch().set;
    setMock.mockClear();
    anonymousAnswer.created = utcString();
    await createOrUpdateAnswer(exportableAnswer, "test-history-id");
    expect(appMock.firestore().batch().set).toHaveBeenCalledTimes(3);

    // first call is for the answer, that we've already tested above
    // second call is creation of interactive state history record
    expect(setMock.mock.calls[1][1]).toEqual({
      answer_id: exportableAnswer.id,
      created_at: {_delegate: {_methodName: "FieldValue.serverTimestamp"}},
      id: "test-history-id",
      question_id: "managed_interactive_123",
      run_key: "fake-run-key",
      state_type: "full",
      type: "anonymous"
    });
    // third call is setting the interactive state history state
    expect(setMock.mock.calls[2][1]).toEqual({...anonymousAnswer, interactive_state_history_id: "test-history-id"});
  });

  describe("createOrUpdateAnswer's afterCommitIssued", () => {
    const embeddable = { ...DefaultManagedInteractive, ref_id: "123-ManagedInteractive" };
    const answer = () => getAnswerWithMetadata({ answerType: "open_response_answer", answerText: "hi" }, embeddable);

    it("runs once, right after the batch commit is issued and before the commit resolves", async () => {
      setAnonymousPortalData({
        type: "anonymous",
        database: { appName: "report-service-dev", sourceKey: "localhost" },
        resourceUrl: "http://example/resource",
        toolId: "activity-player.concord.org",
        toolUserId: "anonymous",
        userType: "learner",
        runKey: "fake-run-key"
      });
      const events: string[] = [];
      let commit: () => void = () => undefined;
      appMock.firestore().batch().commit.mockImplementationOnce(() => {
        events.push("commit issued");
        return new Promise<void>(resolve => { commit = () => { events.push("committed"); resolve(); }; });
      });
      const afterCommitIssued = jest.fn(() => { events.push("after"); });
      const saved = createOrUpdateAnswer(answer(), undefined, afterCommitIssued);
      await new Promise(resolve => setTimeout(resolve, 0));
      expect(events).toEqual(["commit issued", "after"]);
      commit();
      await saved;
      expect(events).toEqual(["commit issued", "after", "committed"]);
      expect(afterCommitIssued).toHaveBeenCalledTimes(1);
    });

    it("does not run when there is no answer doc to write", async () => {
      setPortalData(null);
      const afterCommitIssued = jest.fn();
      await createOrUpdateAnswer(answer(), undefined, afterCommitIssued);
      expect(appMock.firestore().batch().commit).not.toHaveBeenCalled();
      expect(afterCommitIssued).not.toHaveBeenCalled();
    });
  });

  describe("#setLearnerPluginState", () => {
    const state = '{"new": "state"}';

    describe("with no portal data", () => {
      beforeEach(() => setPortalData(null));

      it("should throw an error", async () => {
        expect.assertions(1);
        await expect(setLearnerPluginState(1, state)).rejects.toEqual(new Error("Not logged in"));
      });
    });


    describe("with anonymous portal data", () => {
      beforeEach(() => {
        setAnonymousPortalData({
          type: "anonymous",
          database: {
            appName: "report-service-dev",
            sourceKey: "localhost"
          },
          resourceUrl: "http://example/resource",
          toolId: "activity-player.concord.org",
          toolUserId: "anonymous",
          userType: "learner",
          runKey: ""
        });
      });

      it("should save data", () => {
        return setLearnerPluginState(1, state)
          .then((d) => expect(d).toEqual(state));
      });
    });

    describe("with authenticated portal data", () => {
      beforeEach(() => {
        setPortalData({
          platformId: "testPlatformId",
          platformUserId: "testPlatformUserId",
          contextId: "testContextId",
          resourceLinkId: "testResourceLinkId",
          type: "authenticated",
          offering: {
            id: 1,
            activityUrl: "http://example.com/1",
            rubricUrl: "http://example.com/2",
            locked: false
          },
          userType: "learner",
          database: {
            appName: "report-service-dev",
            sourceKey: "1",
            rawFirebaseJWT: "foo",
          },
          toolId: "2",
          resourceUrl: "http://example.com/3",
          fullName: "Test Testerson",
          learnerKey: "bar",
          basePortalUrl: "http://example.com/",
          portalJWT: {
            alg: "1",
            iat: 2,
            exp: 3,
            uid: 4,
            domain: "5",
            user_type: "learner",
            user_id: "6",
            learner_id: 7,
            class_info_url: "http://example.com/4",
            offering_id: 8
          },
          runRemoteEndpoint: "http://example.com/5",
          rawClassInfo: {} as RawClassInfo,
          collaboratorsDataUrl: "https://example.com/collaborations/1234",
        });
      });

      it("should save data", () => {
        return setLearnerPluginState(1, state)
          .then((d) => expect(d).toEqual(state));
      });
    });
  });

  describe("#getLearnerPluginStateDocId", () => {

    describe("with no portal data", () => {
      beforeEach(() => setPortalData(null));

      it("should return undefined", () => {
        expect(getLearnerPluginStateDocId(1)).toEqual(undefined);
      });

      // the rest of the code is handled with other tests
    });
  });

  describe("#getLearnerPluginState", () => {

    describe("with no portal data", () => {
      beforeEach(() => setPortalData(null));

      it("should return null", async () => {
        await expect(getLearnerPluginState(1)).resolves.toEqual(null);
      });

      // the rest of the code is handled with other tests
    });
  });

  describe("#getLegacyLinkedInteractiveInfo", () => {
    it("calls onError, and not the callback, when the linked answers cannot be read", async () => {
      setAnonymousPortalData({
        type: "anonymous",
        database: { appName: "report-service-dev", sourceKey: "localhost" },
        resourceUrl: "http://example/resource",
        toolId: "activity-player.concord.org",
        toolUserId: "anonymous",
        userType: "learner",
        runKey: "test"
      });
      const error = new Error("permission-denied");
      appMock.firestore().collection().get = jest.fn(() => Promise.reject(error));
      const embeddables = [
        { ...DefaultManagedInteractive, ref_id: "a", linked_interactive: { ref_id: "b" } },
        { ...DefaultManagedInteractive, ref_id: "b" }
      ];
      const activity = { ...DefaultTestActivity, pages: [{ ...DefaultTestPage, sections: [{ ...DefaultTestSection, embeddables }] }] };
      const callback = jest.fn();
      const onError = jest.fn();

      getLegacyLinkedInteractiveInfo("a", { activity }, callback, onError);
      await new Promise(resolve => setTimeout(resolve));

      expect(onError).toHaveBeenCalledWith(error);
      expect(callback).not.toHaveBeenCalled();
    });
  });

  describe("#getLegacyLinkedRefIds", () => {
    it("handles cycles", () => {
      // not needed in function but necessary in passed in map
      const activity: any = null;
      const page: any = null;
      const linkedRefMap: LegacyLinkedRefMap = {
        "a": {activity, page, linkedRefId: "d"},
        "b": {activity, page, linkedRefId: "a"},
        "c": {activity, page, linkedRefId: "b"},
        "d": {activity, page, linkedRefId: "c"}
      };
      const ids = getLegacyLinkedRefIds("d", linkedRefMap);
      expect(ids).toEqual(["c", "b", "a"]);
    });
  });
});

describe("AP run functions", () => {

  const anonymousPortalData: IAnonymousPortalData = {
    type: "anonymous",
    database: {
      appName: "report-service-dev",
      sourceKey: "localhost"
    },
    resourceUrl: "http://example/resource",
    toolId: "activity-player.concord.org",
    toolUserId: "anonymous",
    userType: "learner",
    runKey: "test"
  };

  const portalData: IPortalData = {
    platformId: "testPlatformId",
    platformUserId: "testPlatformUserId",
    contextId: "testContextId",
    resourceLinkId: "testResourceLinkId",
    type: "authenticated",
    offering: {
      id: 1,
      activityUrl: "http://example.com/1",
      rubricUrl: "http://example.com/2",
      locked: false
    },
    userType: "learner",
    database: {
      appName: "report-service-dev",
      sourceKey: "1",
      rawFirebaseJWT: "foo",
    },
    toolId: "2",
    resourceUrl: "http://example.com/3",
    fullName: "Test Testerson",
    learnerKey: "bar",
    basePortalUrl: "http://example.com/",
    portalJWT: {
      alg: "1",
      iat: 2,
      exp: 3,
      uid: 4,
      domain: "5",
      user_type: "learner",
      user_id: "6",
      learner_id: 7,
      class_info_url: "http://example.com/4",
      offering_id: 8
    },
    runRemoteEndpoint: "http://example.com/5",
    rawClassInfo: {} as RawClassInfo,
    collaboratorsDataUrl: "https://example.com/collaborations/1234",
  };

  let appMock: any;
  let signInWithCustomTokenMock: any;
  let signOutMock: any;
  let collectionResult: any;
  let docMock: any;
  let docResult: any;

  beforeEach(async () => {
    docMock = jest.fn(() => docResult);
    docResult = {
      empty: false,
      docs: [{
        id: 1,
        data: jest.fn(() => ({foo: "bar"})),
      }],
      set: jest.fn(() => new Promise<void>((resolve) => resolve())),
      add: jest.fn(() => new Promise<void>((resolve) => resolve())),
    };
    collectionResult = {
      where: jest.fn(() => collectionResult),
      orderBy: jest.fn(() => collectionResult),
      get: jest.fn(() => docResult)
    };
    const collectionMock: any = jest.fn(() => collectionResult);

    signInWithCustomTokenMock = jest.fn();
    signOutMock = jest.fn(() => new Promise<void>((resolve) => resolve()));
    appMock = {
      firestore: jest.fn(() => ({
        collection: collectionMock,
        settings: jest.fn(),
        doc: docMock
      })),
      auth: jest.fn(() => ({
        signInWithCustomToken: signInWithCustomTokenMock,
        signOut: signOutMock
      }))
    };
    jest.spyOn(firebase, "initializeApp").mockImplementation(jest.fn(() => appMock));

    await initializeDB({name: "report-service-dev", preview: false});
  });

  describe("watchQuestionLevelFeedback", () => {
    const feedbackCallback = jest.fn();
    it("throws an error if the portal data isn't set", async () => {
      setPortalData(null);
      await expect(async () => {
        watchQuestionLevelFeedback(feedbackCallback, "test");
      }).rejects.toThrowError("Must set portal data first");
    });

    describe("with anonymous portal data", () => {
      beforeEach(() => {
        setAnonymousPortalData(anonymousPortalData);
      });

      it("returns no feedback for anonymous users", async () => {
        expect(watchQuestionLevelFeedback(feedbackCallback, "test")).toBeInstanceOf(Function);
        expect(feedbackCallback).toBeCalledTimes(0);
      });
    });
  });

  describe("watchActivityLevelFeedback", () => {
    const feedbackCallback = jest.fn();
    it("throws an error if the portal data isn't set", async () => {
      setPortalData(null);
      await expect(async () => {
        watchActivityLevelFeedback(feedbackCallback);
      }).rejects.toThrowError("Must set portal data first");
    });

    describe("with anonymous portal data", () => {
      beforeEach(() => {
        setAnonymousPortalData(anonymousPortalData);
      });

      it("returns no feedback for anonymous users", async () => {
        expect(watchActivityLevelFeedback(feedbackCallback)).toBeInstanceOf(Function);
        expect(feedbackCallback).toBeCalledTimes(0);
      });
    });
  });

  describe("getApRun", () => {
    it("throws an error if the portal data isn't set", async () => {
      setPortalData(null);
      await expect(async () => {
        await getApRun();
      }).rejects.toThrowError("Must set portal data first");
    });

    describe("with anonymous portal data", () => {
      beforeEach(() => {
        setAnonymousPortalData(anonymousPortalData);
      });

      it("works without a sequenceActivity parameter", async () => {
        expect(await getApRun()).toStrictEqual({ id: 1, data: { foo: "bar" } });
        expect(collectionResult.where).toBeCalledTimes(1);
        expect(collectionResult.where).toHaveBeenNthCalledWith(1, "run_key", "==", "test");
        expect(collectionResult.orderBy).toBeCalledWith("updated_at", "desc");
      });

      it("works with a sequenceActivity parameter", async () => {
        expect(await getApRun("test2")).toStrictEqual({ id: 1, data: { foo: "bar" } });
        expect(collectionResult.where).toBeCalledTimes(2);
        expect(collectionResult.where).toHaveBeenNthCalledWith(1, "run_key", "==", "test");
        expect(collectionResult.where).toHaveBeenNthCalledWith(2, "sequence_activity", "==", "test2");
      });

    });

    describe("with authenticated portal data", () => {
      beforeEach(() => {
        setPortalData(portalData);
      });

      it("works without a sequenceActivity parameter", async () => {
        expect(await getApRun()).toStrictEqual({ id: 1, data: { foo: "bar" } });
        expect(collectionResult.where).toBeCalledTimes(4);
        expect(collectionResult.where).toHaveBeenNthCalledWith(1, "platform_id", "==", "testPlatformId");
        expect(collectionResult.where).toHaveBeenNthCalledWith(2, "resource_url", "==", "http://example.com/3");
        expect(collectionResult.where).toHaveBeenNthCalledWith(3, "context_id", "==", "testContextId");
        expect(collectionResult.where).toHaveBeenNthCalledWith(4, "platform_user_id", "==", "testPlatformUserId");
        expect(collectionResult.orderBy).toBeCalledWith("updated_at", "desc");
      });

      it("works with a sequenceActivity parameter", async () => {
        expect(await getApRun("test2")).toStrictEqual({ id: 1, data: { foo: "bar" } });
        expect(collectionResult.where).toBeCalledTimes(5);
        expect(collectionResult.where).toHaveBeenNthCalledWith(1, "platform_id", "==", "testPlatformId");
        expect(collectionResult.where).toHaveBeenNthCalledWith(2, "resource_url", "==", "http://example.com/3");
        expect(collectionResult.where).toHaveBeenNthCalledWith(3, "context_id", "==", "testContextId");
        expect(collectionResult.where).toHaveBeenNthCalledWith(4, "platform_user_id", "==", "testPlatformUserId");
        expect(collectionResult.where).toHaveBeenNthCalledWith(5, "sequence_activity", "==", "test2");
      });
    });
  });

  describe("createOrUpdateApRun", () => {
    it("throws an error if the portal data isn't set", async () => {
      setPortalData(null);
      await expect(async () => {
        await createOrUpdateApRun({pageId: 1});
      }).rejects.toThrowError("Must set portal data first");
    });

    describe("with anonymous portal data", () => {
      beforeEach(() => {
        setAnonymousPortalData(anonymousPortalData);
      });

      it("works without a sequenceActivity parameter", async () => {
        await createOrUpdateApRun({ pageId: 1 });
        expect(docMock).toHaveBeenCalledWith("sources/localhost/ap_runs/1");
        expect(docResult.set).toHaveBeenCalled();
      });

      it("works with a sequenceActivity parameter", async () => {
        await createOrUpdateApRun({ pageId: 1, sequenceActivity: "test2" });
        expect(docMock).toHaveBeenCalledWith("sources/localhost/ap_runs/1");
        expect(docResult.set).toHaveBeenCalled();
      });

    });

    describe("with authenticated portal data", () => {
      beforeEach(() => {
        setPortalData(portalData);
      });

      it("works without a sequenceActivity parameter", async () => {
        await createOrUpdateApRun({ pageId: 1 });
        expect(docMock).toHaveBeenCalledWith("sources/1/ap_runs/1");
        expect(docResult.set).toHaveBeenCalled();
      });

      it("works with a sequenceActivity parameter", async () => {
        await createOrUpdateApRun({ pageId: 1, sequenceActivity: "test2" });
        expect(docMock).toHaveBeenCalledWith("sources/1/ap_runs/1");
        expect(docResult.set).toHaveBeenCalled();
      });

    });
  });
});

describe("chatParentPath", () => {
  it("builds the anonymous per-page path", () => {
    expect(chatParentPath({ kind: "anonymous", source: "authoring.concord.org", key: "run-key-12345", activityId: 7, pageId: 42 }))
      .toBe("sources/authoring.concord.org/chats/run-key-12345/activities/7/pages/42");
  });

  it("builds the learner per-offering path", () => {
    expect(chatParentPath({ kind: "learner", source: "learn.concord.org", uid: "uid-1", offeringId: "123" }))
      .toBe("sources/learn.concord.org/chats/uid-1/offerings/123");
  });
});

describe("matchAssistant callable", () => {
  let functionsMock: any;
  let firestoreMock: any;
  let callable: jest.Mock;

  beforeEach(() => {
    callable = jest.fn(async () => ({ data: { provider: "foreverlearning" } }));
    functionsMock = { useEmulator: jest.fn(), httpsCallable: jest.fn(() => callable) };
    firestoreMock = { settings: jest.fn(), useEmulator: jest.fn() };
    const app: any = { firestore: () => firestoreMock, functions: () => functionsMock, auth: jest.fn() };
    jest.spyOn(firebase, "initializeApp").mockImplementation(jest.fn(() => app));
    jest.spyOn(console, "warn").mockImplementation(() => undefined);
  });

  afterEach(() => {
    window.history.replaceState(null, "", "/");
    jest.restoreAllMocks();
  });

  it("sends only the resource URL and returns the result's data", async () => {
    await initializeDB({ name: "report-service-dev", preview: false });
    await expect(callMatchAssistant("https://authoring.concord.org/sequences/3")).resolves
      .toEqual({ provider: "foreverlearning" });
    expect(functionsMock.httpsCallable).toHaveBeenCalledWith("matchAssistant");
    expect(callable).toHaveBeenCalledWith({ resourceUrl: "https://authoring.concord.org/sequences/3" });
    expect(functionsMock.useEmulator).not.toHaveBeenCalled();
  });

  it("targets the Functions emulator with ?emulator=true", async () => {
    window.history.replaceState(null, "", "/?emulator=true");
    await initializeDB({ name: "report-service-dev", preview: false });
    expect(functionsMock.useEmulator).toHaveBeenCalledWith("localhost", 5001);
    expect(firestoreMock.useEmulator).toHaveBeenCalledWith("localhost", 9090);
  });
});
