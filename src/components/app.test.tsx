import React from "react";
import $ from "jquery";
(window as any).jQuery = $;
(window as any).$ = $;
import "jquery-ui";
import { App } from "./app";
import { kDefaultFixedWidthLayout } from "../utilities/activity-utils";
import { shallow } from "enzyme";
import { Activity } from "../types";
import { ActivityNav } from "./activity-header/activity-nav";
import { Header } from "./activity-header/header";
import { Footer } from "./activity-introduction/footer";
import { EmbeddablePlugin } from "../components/activity-page/plugins/embeddable-plugin";
import { Error } from "./error/error";
import { IdleWarning } from "./error/idle-warning";
import { NoTutor } from "./chat/no-tutor";
import { setAnonymousPortalData, setPortalData } from "../firebase-db";
import { IAnonymousPortalData } from "../portal-types";
import _activitySinglePage from "../data/version-2/sample-new-sections-single-page-layout.json";
import _activity from "../data/version-2/sample-new-sections-multiple-layout-types.json";
import _activityWithGlossary from "../data/version-2/sample-new-sections-glossary-plugin.json";
import _activityOnIpad from "../data/version-2/sample-new-sections-ipad-friendly.json";

// monkeypatch crypto to fix issue with uuid in interactive-api-host reporting getRandomValues not available
(global as any).crypto = {
  getRandomValues: (array: any[]) => {
    let l = array.length;
    while (l--) {
      array[l] = Math.floor(Math.random() * 256);
    }
    return array;
  }
};

const activity = _activity as Activity;
const activityWithGlossary = _activityWithGlossary as Activity;
const activitySinglePage = _activitySinglePage as Activity;
const activityOnIpad = _activityOnIpad as Activity;

describe("App component", () => {
  it("renders component", () => {
    const wrapper = shallow(<App />);
    expect(wrapper.find('[data-cy="app"]').length).toBe(1);
    wrapper.setState({ activity });
    expect(wrapper.find(ActivityNav).length).toBe(2);
    // The top and bottom page-nav landmarks must have distinct accessible names (AP-84)
    expect(wrapper.find(ActivityNav).at(0).prop("ariaLabel")).toBe("Page navigation");
    expect(wrapper.find(ActivityNav).at(1).prop("ariaLabel")).toBe("Page navigation (bottom)");
    expect(wrapper.find(Header).length).toBe(1);
    expect(wrapper.find(Footer).length).toBe(1);
  });
  it("renders a skip-to-main-content link as the first focusable element", () => {
    const wrapper = shallow(<App />);
    wrapper.setState({ activity });
    const skipLink = wrapper.find(".skip-link");
    expect(skipLink.length).toBe(1);
    expect(skipLink.prop("href")).toBe("#main-content");
    expect(skipLink.text()).toBe("Skip to main content");
    // the link must precede the header so it is the first focusable element on the page
    const appChildren = wrapper.find('[data-cy="app"]').children();
    expect(appChildren.first().hasClass("skip-link")).toBe(true);
  });
  it("does not render the skip link when there is no main-content target", () => {
    // No activity yet (initial loading), so #main-content is not rendered; the
    // skip link must not be a dead in-page link.
    const wrapper = shallow(<App />);
    expect(wrapper.find(".skip-link").length).toBe(0);
    expect(wrapper.find("#main-content").length).toBe(0);
    // error state with no activity also has no main-content target
    wrapper.setState({ errorType: "auth" });
    expect(wrapper.find(".skip-link").length).toBe(0);
  });
  it("renders a focusable skip-link target wrapping the main content", () => {
    const wrapper = shallow(<App />);
    wrapper.setState({ activity });
    // The target is a plain <div>, not a <main>: the layout rendered inside
    // provides the single <main> landmark, so a <main> here would nest landmarks.
    const target = wrapper.find("div#main-content");
    expect(target.length).toBe(1);
    // tabIndex -1 makes the target programmatically focusable for the skip link
    expect(target.prop("tabIndex")).toBe(-1);
  });
  it("renders single page activity at the default fixed width", () => {
    const wrapper = shallow(<App />);
    wrapper.setState({ activity: activitySinglePage });
    expect(wrapper.find(ActivityNav).length).toBe(0);
    expect(wrapper.find(Header).length).toBe(1);
    expect(wrapper.find(Footer).length).toBe(1);
    expect(wrapper.find(".activity").length).toBe(1);
    expect(wrapper.find(".fixed-width-1100px").length).toBe(1);
    expect(wrapper.find(".fixed-width-ipad-friendly").length).toBe(0);
  });
  it("renders an ipad activity at the ipad friendly fixed width", () => {
    const wrapper = shallow(<App />);
    wrapper.setState({ activity: activityOnIpad });
    expect(wrapper.find(".fixed-width-1100px").length).toBe(0);
    expect(wrapper.find(".fixed-width-ipad-friendly").length).toBe(1);
  });
  it("loads plugin scripts", () => {
    const wrapper = shallow(<App />);
    wrapper.setState({ activity: activityWithGlossary, pluginsLoaded: true });
    expect(wrapper.find(EmbeddablePlugin).length).toBe(1);
  });
  it("renders error when auth fails and no activity is loaded", () => {
    const wrapper = shallow(<App />);
    wrapper.setState({ errorType: "auth" });
    expect(wrapper.find(Error).length).toBe(1);
    expect(wrapper.find(Error).prop("type")).toBe("auth");
    expect(wrapper.find(`.activity.fixed-width-${kDefaultFixedWidthLayout}`).length).toBe(1);
  });

  describe("footer", () => {
    const completionPage = activity.pages.findIndex(page => page.is_completion) + 1;

    it.each([
      ["home page", 0, true],
      ["content page", 1, false],
      ["completion page", completionPage, false]
    ])("renders one footer on the %s, with project content only on the home page", (_name, currentPage, showProjectContent) => {
      const wrapper = shallow(<App />);
      wrapper.setState({ activity, currentPage });
      const footer = wrapper.find(Footer);
      expect(footer.length).toBe(1);
      expect(footer.prop("project")).toBe(activity.project);
      expect(footer.prop("showProjectContent")).toBe(showProjectContent);
    });

    it("shows project content on every page of a single-page activity", () => {
      const wrapper = shallow(<App />);
      wrapper.setState({ activity: activitySinglePage });
      expect(wrapper.find(Footer).prop("showProjectContent")).toBe(true);
    });

    it("renders the footer as the last child of the activity, after the activity-level plugins", () => {
      const wrapper = shallow(<App />);
      [0, 1].forEach(currentPage => {
        wrapper.setState({ activity: activityWithGlossary, pluginsLoaded: true, currentPage });
        expect(wrapper.find(EmbeddablePlugin).length).toBe(1);
        expect(wrapper.find('[data-cy="activity"]').children().last().is(Footer)).toBe(true);
      });
    });

    it("renders the footer on the idle screen", () => {
      const wrapper = shallow(<App />);
      wrapper.setState({ activity, currentPage: 1, idle: true });
      expect(wrapper.find(IdleWarning).length).toBe(1);
      expect(wrapper.find(Footer).length).toBe(1);
    });

    const expectStatusScreen = (wrapper: ReturnType<typeof shallow>) => {
      const screen = wrapper.find(`.activity.fixed-width-${kDefaultFixedWidthLayout}`);
      expect(screen.length).toBe(1);
      expect(wrapper.find(Footer).length).toBe(1);
      const footer = screen.children().last();
      expect(footer.is(Footer)).toBe(true);
      expect(footer.prop("project")).toBeNull();
      expect(footer.prop("showProjectContent")).toBe(false);
    };

    it("renders the footer on the error screen with no activity", () => {
      const wrapper = shallow(<App />);
      wrapper.setState({ errorType: "auth" });
      expectStatusScreen(wrapper);
    });

    it("renders the footer on the loading overrides screen", () => {
      const wrapper = shallow(<App />);
      wrapper.setState({ loadingOverrides: true });
      expect(wrapper.find(".activity").text()).toContain("Loading overrides…");
      expectStatusScreen(wrapper);
    });

    it("renders the footer on the activity loading screen", () => {
      const wrapper = shallow(<App />);
      wrapper.setState({ loadingOverrides: false, showSequenceIntro: false, activity: undefined });
      expect(wrapper.find(".activity").text()).toContain("Loading");
      expectStatusScreen(wrapper);
    });

    it("has no version info outside the footer", () => {
      const wrapper = shallow(<App />);
      wrapper.setState({ activity });
      // shallow rendering does not render inside Footer, so any match here is outside it
      expect(wrapper.find(".version-info").length).toBe(0);
      expect(wrapper.find('[data-cy="version-info"]').length).toBe(0);
    });
  });

  describe("a page with no tutor", () => {
    const anonymous = {
      type: "anonymous", userType: "learner", runKey: "run-key-123456",
      resourceUrl: "https://authoring.concord.org/activities/123", toolId: "tool", toolUserId: "anonymous",
      database: { appName: "report-service-dev", sourceKey: "auth.concord.org" },
    } as unknown as IAnonymousPortalData;
    const withChat = () => window.history.replaceState({}, "", "/?chat=true");
    afterEach(() => {
      window.history.replaceState({}, "", "/");
      setPortalData(null);
    });

    it("renders NoTutor with chat off", () => {
      setAnonymousPortalData(anonymous);
      const wrapper = shallow(<App />);
      wrapper.setState({ activity, currentPage: 1 });
      expect(wrapper.find(NoTutor).length).toBe(1);
    });

    it("renders no NoTutor with chat on, a content page and a chat identity", () => {
      withChat();
      setAnonymousPortalData(anonymous);
      const wrapper = shallow(<App />);
      wrapper.setState({ activity, currentPage: 1 });
      expect(wrapper.find(NoTutor).length).toBe(0);
    });

    it("renders NoTutor with chat on and no chat identity", () => {
      withChat();
      const wrapper = shallow(<App />);
      wrapper.setState({ activity, currentPage: 1 });
      expect(wrapper.find(NoTutor).length).toBe(1);
    });
  });
});
