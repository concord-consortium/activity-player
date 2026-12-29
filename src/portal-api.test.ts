import jwt from "jsonwebtoken";
import superagent from "superagent";
import { firebaseAppName, clearFirebaseAppName, fetchPortalData, refreshPortalJWT, refreshActivityPlayerFirebaseJWT, refreshTokenServiceJWT } from "./portal-api";
import { PortalJWT } from "./portal-types";
import { setQueryValue } from "./utilities/url-query";

const mockRequest: Record<string, jest.Mock> = {
  set: jest.fn(() => mockRequest),
  query: jest.fn(() => mockRequest),
  timeout: jest.fn(() => mockRequest),
  end: jest.fn()
};
jest.mock("superagent", () => ({ get: jest.fn(() => mockRequest) }));

beforeEach(() => jest.clearAllMocks());

describe("refreshPortalJWT", () => {
  it("re-mints with the current portal JWT, a Bearer/JWT header and a timeout", async () => {
    const token = jwt.sign({ uid: 7 }, "secret");
    mockRequest.end.mockImplementation((cb: any) => cb(null, { body: { token } }));
    const [raw, decoded] = await refreshPortalJWT("https://portal", "abc");
    expect(superagent.get).toHaveBeenCalledWith("https://portal/api/v1/jwt/portal");
    expect(mockRequest.set).toHaveBeenCalledWith("Authorization", "Bearer/JWT abc");
    expect(mockRequest.timeout).toHaveBeenCalledWith(10000);
    expect(raw).toBe(token);
    expect(decoded.uid).toBe(7);
  });
});

describe("refreshActivityPlayerFirebaseJWT", () => {
  it("mints the report-service Firebase JWT for the class with the current portal JWT and a timeout", async () => {
    const token = jwt.sign({ claims: { user_type: "learner" } }, "secret");
    mockRequest.end.mockImplementation((cb: any) => cb(null, { body: { token } }));
    const [raw] = await refreshActivityPlayerFirebaseJWT("https://portal/", "abc", "class-hash");
    expect(superagent.get).toHaveBeenCalledWith("https://portal/api/v1/jwt/firebase");
    expect(mockRequest.query).toHaveBeenCalledWith({ firebase_app: firebaseAppName(), class_hash: "class-hash" });
    expect(mockRequest.set).toHaveBeenCalledWith("Authorization", "Bearer/JWT abc");
    expect(mockRequest.timeout).toHaveBeenCalledWith(10000);
    expect(raw).toBe(token);
  });
});

describe("refreshTokenServiceJWT", () => {
  it("mints the token-service Firebase JWT with the current portal JWT and a timeout", async () => {
    const token = jwt.sign({ uid: "user" }, "secret");
    mockRequest.end.mockImplementation((cb: any) => cb(null, { body: { token } }));
    const [raw] = await refreshTokenServiceJWT("https://portal/", "abc");
    expect(superagent.get).toHaveBeenCalledWith("https://portal/api/v1/jwt/firebase");
    expect(mockRequest.query).toHaveBeenCalledWith({ firebase_app: "token-service" });
    expect(mockRequest.set).toHaveBeenCalledWith("Authorization", "Bearer/JWT abc");
    expect(mockRequest.timeout).toHaveBeenCalledWith(10000);
    expect(raw).toBe(token);
  });
});

describe("firebaseAppName", () => {

  beforeEach(() => {
    clearFirebaseAppName();
  });

  describe("with different urls", () => {
    const oldWindowLocation = window.location;
    const url = document.createElement("a");

    beforeEach(() => {
      // Need to mock window location
      // The properties of `a` elements match the origin, hostname, pathname props of window.location
      // so that is a hacky way to mock the window location

      // @ts-expect-error: mocking window location
      delete window.location;
      // @ts-expect-error: mocking window location
      window.location = url;
    });

    afterEach(() => {
      // restore `window.location` to the `jsdom` `Location` object
      window.location = oldWindowLocation;
    });

    it("returns report-service-pro when the url is https://activity-player.concord.org", () => {
      url.href = "https://activity-player.concord.org";
      expect(firebaseAppName()).toBe("report-service-pro");
    });

    it("returns report-service-dev on a branch url", () => {
      url.href = "https://activity-player.concord.org/branch/foo";
      expect(firebaseAppName()).toBe("report-service-dev");
    });

    it("returns report-service-dev on localhost url", () => {
      url.href = "http://localhost:8080";
      expect(firebaseAppName()).toBe("report-service-dev");
    });

    it("can be overridden to report-service-pro with a branch url", () => {
      url.href = "https://activity-player.concord.org/branch/foo?firebaseApp=report-service-pro";
      expect(firebaseAppName()).toBe("report-service-pro");
    });

  });

});

describe("fetchPortalData", () => {
  const classInfoUrl = "https://portal/api/v1/classes/1";
  const classInfo = {
    id: 1, uri: classInfoUrl, name: "Class", state: "MA", class_hash: "hash", teachers: [], offerings: [],
    students: [
      { id: "https://portal/users/7", first_name: "Pat", last_name: "Teacher", is_teacher_preview_student: true },
      { id: "https://portal/users/8", first_name: "Sam", last_name: "Student", is_teacher_preview_student: false },
      { id: "https://portal/users/9", first_name: "Old", last_name: "Portal" }
    ]
  };
  const firebaseToken = jwt.sign({ returnUrl: "https://portal/learners/5",
    claims: { user_type: "learner", platform_id: "https://portal", platform_user_id: 7 } }, "secret");
  const launchAs = (uid: number) => fetchPortalData("raw-portal-jwt", {
    uid, user_type: "learner", domain: "https://portal/", class_info_url: classInfoUrl, offering_id: 3
  } as PortalJWT);

  beforeEach(() => {
    setQueryValue("domain", "https://portal/");
    mockRequest.end.mockImplementation((cb: any) => {
      const calls = (superagent.get as jest.Mock).mock.calls;
      const url = calls[calls.length - 1][0];
      if (url === classInfoUrl) cb(null, { body: classInfo });
      else if (url.includes("/api/v1/offerings/")) cb(null, { body: { id: 3, activity_url: "https://authoring/1", rubric_url: "", locked: false, students: [] } });
      else cb(null, { body: { token: firebaseToken } });
    });
  });
  afterEach(() => window.history.replaceState(null, "", "/"));

  it("marks a launch by a teacher's Learner Mode account", async () => {
    const portalData = await launchAs(7);
    expect(portalData.fullName).toBe("Pat Teacher");
    expect(portalData.isTeacherPreviewStudent).toBe(true);
  });

  it("does not mark a student in the same class", async () => {
    const portalData = await launchAs(8);
    expect(portalData.fullName).toBe("Sam Student");
    expect(portalData.isTeacherPreviewStudent).toBe(false);
  });

  it("does not mark a student when the portal sends no flag", async () => {
    const portalData = await launchAs(9);
    expect(portalData.fullName).toBe("Old Portal");
    expect(portalData.isTeacherPreviewStudent).toBe(false);
  });
});
