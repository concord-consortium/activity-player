import React from "react";
import { shallow, ShallowWrapper } from "enzyme";
import { App } from "./app";
import { Header } from "./activity-header/header";
import { SequenceIntroduction } from "./sequence-introduction/sequence-introduction";
import { IdleWarning } from "./error/idle-warning";
import { kSessionExpiredMessage } from "./error/error-messages";
import { Logger } from "../lib/logger";
import { setQueryValue } from "../utilities/url-query";
import _activity from "../data/version-2/sample-new-sections-multiple-layout-types.json";
import _sequence from "../data/version-2/sample-new-sections-sequence.json";

let mockBearerToken: string | null = null;
jest.mock("../utilities/auth-utils", () => ({
  ...jest.requireActual("../utilities/auth-utils"),
  getBearerToken: () => mockBearerToken
}));

const iat = Math.floor(Date.now() / 1000);
const mockPortalJWT = (userType: string) => ({ uid: 7, user_type: userType, learner_id: 5, offering_id: 3, class_info_url: "c", iat, exp: iat + 3600 });
const mockFetchPortalJWT = jest.fn();
const mockGetFirebaseJWT = jest.fn();
const mockRefreshActivityPlayerFirebaseJWT = jest.fn();
const mockFetchPortalData = jest.fn();
const mockPortalData = {
    type: "authenticated", userType: "learner", contextId: "class-hash", basePortalUrl: "https://portal/",
    offering: { id: 3, activityUrl: "https://authoring/activities/1", rubricUrl: "", locked: false },
    platformId: "https://portal", platformUserId: "7", resourceLinkId: "3",
    database: { appName: "report-service-dev", sourceKey: "source", rawFirebaseJWT: "launch-firebase-jwt" },
    runRemoteEndpoint: "https://portal/learners/5"
};
jest.mock("../portal-api", () => ({
  ...jest.requireActual("../portal-api"),
  fetchPortalJWT: (...args: any[]) => mockFetchPortalJWT(...args),
  fetchPortalData: (...args: any[]) => mockFetchPortalData(...args),
  getFirebaseJWT: (...args: any[]) => mockGetFirebaseJWT(...args),
  refreshActivityPlayerFirebaseJWT: (...args: any[]) => mockRefreshActivityPlayerFirebaseJWT(...args)
}));

jest.mock("../firebase-db", () => ({
  ...jest.requireActual("../firebase-db"),
  initializeDB: jest.fn(() => Promise.resolve()),
  initializeAnonymousDB: jest.fn(() => Promise.resolve()),
  signInWithToken: jest.fn(() => Promise.resolve()),
  getApRun: jest.fn(() => Promise.resolve(null)),
  createOrUpdateApRun: jest.fn()
}));

jest.mock("../lara-api", () => ({
  ...jest.requireActual("../lara-api"),
  getActivityDefinition: jest.fn(() => Promise.resolve(_activity)),
  getSequenceDefinition: jest.fn(() => Promise.resolve(_sequence))
}));

jest.mock("../lib/logger", () => ({
  ...jest.requireActual("../lib/logger"),
  getLoggingTeacherUsername: () => "7@portal"
}));

let mockJobExecutorConfig: any = null;
jest.mock("../firebase-job-executor", () => ({
  ...jest.requireActual("../firebase-job-executor"),
  configure: (config: any) => { mockJobExecutorConfig = config; }
}));

const mockInitializePortalJWTManager = jest.fn();
let mockCreatedManager: any = null;
jest.mock("../portal-jwt-manager", () => {
  const actual = jest.requireActual("../portal-jwt-manager");
  return {
    ...actual,
    initializePortalJWTManager: (options: any) => {
      mockInitializePortalJWTManager(options);
      mockCreatedManager = actual.initializePortalJWTManager(options);
      return mockCreatedManager;
    }
  };
});

const mockInitializeObjectStorageJWT = jest.fn();
jest.mock("../firebase-jwt-cache", () => {
  const actual = jest.requireActual("../firebase-jwt-cache");
  return {
    ...actual,
    initializeObjectStorageJWT: (options: any) => {
      mockInitializeObjectStorageJWT(options);
      return actual.initializeObjectStorageJWT(options);
    }
  };
});

const mountApp = async () => {
  const wrapper = shallow(<App />);
  for (let i = 0; i < 20; i++) await new Promise(r => setTimeout(r, 0));
  return wrapper;
};

describe("App portal token handling", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockJobExecutorConfig = null;
    mockCreatedManager = null;
    mockFetchPortalData.mockResolvedValue(mockPortalData);
  });
  afterEach(() => {
    jest.requireActual("../portal-jwt-manager").getPortalJWTManager()?.dispose();
  });

  it("creates the portal JWT manager and the object storage token for a learner launch", async () => {
    mockBearerToken = "launch-token";
    mockFetchPortalJWT.mockResolvedValue({ basePortalUrl: "https://portal/", rawPortalJWT: "portal-jwt", portalJWT: mockPortalJWT("learner") });
    const wrapper = await mountApp();
    expect(wrapper.state("errorType")).toBeNull();
    expect(mockInitializePortalJWTManager).toHaveBeenCalledWith(expect.objectContaining({ rawPortalJWT: "portal-jwt" }));
    expect(mockInitializeObjectStorageJWT).toHaveBeenCalledWith(expect.objectContaining({ rawFirebaseJWT: "launch-firebase-jwt" }));
  });

  it("mints the object storage token for the class through the portal JWT manager", async () => {
    mockBearerToken = "launch-token";
    mockFetchPortalJWT.mockResolvedValue({ basePortalUrl: "https://portal/", rawPortalJWT: "portal-jwt", portalJWT: mockPortalJWT("learner") });
    mockRefreshActivityPlayerFirebaseJWT.mockResolvedValue(["fresh-firebase-jwt"]);
    await mountApp();
    const { mint } = mockInitializeObjectStorageJWT.mock.calls[0][0];
    const withToken = jest.spyOn(mockCreatedManager, "withToken");
    await expect(mint()).resolves.toBe("fresh-firebase-jwt");
    expect(withToken).toHaveBeenCalledTimes(1);
    expect(mockRefreshActivityPlayerFirebaseJWT).toHaveBeenCalledWith("https://portal/", "portal-jwt", "class-hash");
  });

  it("stops the portal JWT manager's timer when learner setup fails", async () => {
    mockBearerToken = "launch-token";
    mockFetchPortalJWT.mockResolvedValue({ basePortalUrl: "https://portal/", rawPortalJWT: "portal-jwt", portalJWT: mockPortalJWT("learner") });
    mockFetchPortalData.mockRejectedValue(new Error("class info unavailable"));
    const dispose = jest.spyOn(jest.requireActual("../portal-jwt-manager").PortalJWTManager.prototype, "dispose");
    const wrapper = await mountApp();
    expect(wrapper.state("errorType")).toBe("auth");
    expect(mockCreatedManager).not.toBeNull();
    expect(dispose.mock.contexts).toContain(mockCreatedManager);
    dispose.mockRestore();
  });

  it("creates neither for a teacher launch", async () => {
    mockBearerToken = "launch-token";
    mockFetchPortalJWT.mockResolvedValue({ basePortalUrl: "https://portal/", rawPortalJWT: "portal-jwt", portalJWT: mockPortalJWT("teacher") });
    const wrapper = await mountApp();
    expect(mockFetchPortalJWT).toHaveBeenCalled();
    expect(wrapper.state("errorType")).toBeNull();
    expect(mockInitializePortalJWTManager).not.toHaveBeenCalled();
    expect(mockInitializeObjectStorageJWT).not.toHaveBeenCalled();
  });

  it("creates neither for an anonymous run", async () => {
    mockBearerToken = null;
    await mountApp();
    expect(mockJobExecutorConfig).not.toBeNull();
    expect(mockInitializePortalJWTManager).not.toHaveBeenCalled();
    expect(mockInitializeObjectStorageJWT).not.toHaveBeenCalled();
  });

  it("reports an expired session to the caller without switching the app to an error screen", async () => {
    mockBearerToken = "launch-token";
    mockFetchPortalJWT.mockResolvedValue({ basePortalUrl: "https://portal/", rawPortalJWT: "portal-jwt", portalJWT: mockPortalJWT("learner") });
    const wrapper = await mountApp();
    expect(wrapper.state("errorType")).toBeNull();
    mockGetFirebaseJWT.mockRejectedValue("Signature has expired");
    await expect(mockJobExecutorConfig.getFirebaseJWT("report-service-dev")).rejects.toMatchObject({ message: kSessionExpiredMessage });
    for (let i = 0; i < 5; i++) await new Promise(r => setTimeout(r, 0));
    expect(wrapper.state("errorType")).toBeNull();
  });
});

describe("App header name", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockFetchPortalData.mockResolvedValue(mockPortalData);
  });
  afterEach(() => {
    jest.requireActual("../portal-jwt-manager").getPortalJWTManager()?.dispose();
    window.history.replaceState(null, "", "/");
  });

  const header = (wrapper: ShallowWrapper) => wrapper.find(Header);

  it("shows a Learner Mode account's name with the (LM) tag", async () => {
    mockBearerToken = "launch-token";
    mockFetchPortalJWT.mockResolvedValue({ basePortalUrl: "https://portal/", rawPortalJWT: "portal-jwt", portalJWT: mockPortalJWT("learner") });
    mockFetchPortalData.mockResolvedValue({ ...mockPortalData, fullName: "Pat Teacher", isTeacherPreviewStudent: true });
    const wrapper = await mountApp();
    expect(header(wrapper).prop("userName")).toBe("Pat Teacher");
    expect(header(wrapper).prop("isTeacherPreviewStudent")).toBe(true);
  });

  it("shows a student's name without the tag", async () => {
    mockBearerToken = "launch-token";
    mockFetchPortalJWT.mockResolvedValue({ basePortalUrl: "https://portal/", rawPortalJWT: "portal-jwt", portalJWT: mockPortalJWT("learner") });
    mockFetchPortalData.mockResolvedValue({ ...mockPortalData, fullName: "Sam Student", isTeacherPreviewStudent: false });
    const wrapper = await mountApp();
    expect(header(wrapper).prop("userName")).toBe("Sam Student");
    expect(header(wrapper).prop("isTeacherPreviewStudent")).toBe(false);
  });

  it("shows Anonymous without the tag on a teacher's preview from the portal", async () => {
    mockBearerToken = null;
    setQueryValue("preview", "true");
    setQueryValue("domain", "https://portal/");
    setQueryValue("domain_uid", "7");
    const wrapper = await mountApp();
    expect(header(wrapper).prop("userName")).toBe("Anonymous");
    expect(header(wrapper).prop("isTeacherPreviewStudent")).toBe(false);
  });

  it("shows Anonymous without the tag in the teacher edition from the portal", async () => {
    mockBearerToken = null;
    setQueryValue("mode", "teacher-edition");
    setQueryValue("domain", "https://portal/");
    setQueryValue("domain_uid", "7");
    const wrapper = await mountApp();
    expect(wrapper.state("teacherEditionMode")).toBe(true);
    expect(header(wrapper).prop("userName")).toBe("Anonymous");
    expect(header(wrapper).prop("isTeacherPreviewStudent")).toBe(false);
  });

  it("keeps Teacher without the tag in the teacher edition from the class dashboard", async () => {
    mockBearerToken = "launch-token";
    setQueryValue("mode", "teacher-edition");
    mockFetchPortalJWT.mockResolvedValue({ basePortalUrl: "https://portal/", rawPortalJWT: "portal-jwt", portalJWT: mockPortalJWT("teacher") });
    const wrapper = await mountApp();
    expect(header(wrapper).prop("userName")).toBe("Teacher");
    expect(header(wrapper).prop("isTeacherPreviewStudent")).toBe(false);
  });

  it("shows the (LM) tag on a sequence's introduction page", async () => {
    mockBearerToken = "launch-token";
    setQueryValue("sequence", "https://authoring/sequences/1.json");
    mockFetchPortalJWT.mockResolvedValue({ basePortalUrl: "https://portal/", rawPortalJWT: "portal-jwt", portalJWT: mockPortalJWT("learner") });
    mockFetchPortalData.mockResolvedValue({ ...mockPortalData, fullName: "Pat Teacher", isTeacherPreviewStudent: true });
    const wrapper = await mountApp();
    expect(wrapper.state("showSequenceIntro")).toBe(true);
    expect(wrapper.find(SequenceIntroduction).prop("username")).toBe("Pat Teacher");
    expect(wrapper.find(SequenceIntroduction).prop("isTeacherPreviewStudent")).toBe(true);
  });

  it("logs a Learner Mode account under its bare name", async () => {
    const appElement = document.createElement("div");
    appElement.id = "app";
    document.body.appendChild(appElement);
    const initializeLogger = jest.spyOn(Logger, "initializeLogger").mockImplementation(() => undefined);
    mockBearerToken = "launch-token";
    mockFetchPortalJWT.mockResolvedValue({ basePortalUrl: "https://portal/", rawPortalJWT: "portal-jwt", portalJWT: mockPortalJWT("learner") });
    mockFetchPortalData.mockResolvedValue({ ...mockPortalData, fullName: "Pat Teacher", isTeacherPreviewStudent: true });
    await mountApp();
    expect(initializeLogger).toHaveBeenCalledWith(expect.objectContaining({ username: "Pat Teacher" }));
    initializeLogger.mockRestore();
    appElement.remove();
  });

  const idleWarningFor = async (portalData: Record<string, unknown>) => {
    mockBearerToken = "launch-token";
    mockFetchPortalJWT.mockResolvedValue({ basePortalUrl: "https://portal/", rawPortalJWT: "portal-jwt", portalJWT: mockPortalJWT("learner") });
    mockFetchPortalData.mockResolvedValue(portalData);
    const wrapper = await mountApp();
    wrapper.setState({ idle: true });
    return wrapper.find(IdleWarning);
  };

  it("tags a Learner Mode account's name in the idle warning", async () => {
    const warning = await idleWarningFor({ ...mockPortalData, fullName: "Pat Teacher", isTeacherPreviewStudent: true });
    expect(warning.prop("username")).toBe("Pat Teacher");
    expect(warning.prop("isTeacherPreviewStudent")).toBe(true);
  });

  it("leaves a student's name untagged in the idle warning", async () => {
    const warning = await idleWarningFor({ ...mockPortalData, fullName: "Sam Student" });
    expect(warning.prop("username")).toBe("Sam Student");
    expect(warning.prop("isTeacherPreviewStudent")).toBe(false);
  });
});
