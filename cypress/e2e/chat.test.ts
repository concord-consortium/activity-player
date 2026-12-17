import ActivityPage from "../support/elements/activity-page";
import Chat from "../support/elements/chat";

const activityPage = new ActivityPage;
const chat = new Chat;

// Coverage for the assembled showChat gate in app.tsx. Its helpers (resolveChatEnabled,
// getChatIdentity, shouldShowChat) have unit tests, but the composed behaviour that actually enforces
// EXT-2 (no chat on single-page activities) and EXT-7 (no chat on the completion page) had none.
//
// Two flags matter here and both are deliberate:
//   - `chatDebug` forces the no-backend DebugTransport, whose seeded "what would be sent" turn the
//     tests below assert. Without it, a bundled sample WITH a numeric activity id (the sample
//     sequences, for one) takes the live transport and writes real chat docs to
//     report-service-dev from CI. `chatDebug=fake` swaps in the fake assistant, also with no backend.
//   - `preview` is NOT used. Anonymous preview runs resolve to no chat identity at all (the run key is
//     literally "preview", which getChatIdentity rejects), so the gate would be off for the wrong
//     reason and every assertion below would pass vacuously.
const chatUrl = (activity: string, extra = "") =>
  `?activity=${activity}&chat=true&chatDebug=true${extra}`;

context("Chat tutor sidebar gate", () => {
  describe("the ?chat flag", () => {
    it("does not render the launcher without the flag", () => {
      cy.visit("?activity=sample-activity-1");
      activityPage.getPage(2).click();
      activityPage.getPageContent().should("be.visible"); // page rendered, so absence below is real
      chat.getLauncher().should("not.exist");
    });

    it("does not render the launcher for ?chat=false", () => {
      cy.visit("?activity=sample-activity-1&chat=false&chatDebug=true");
      activityPage.getPage(2).click();
      activityPage.getPageContent().should("be.visible");
      chat.getLauncher().should("not.exist");
    });

    it("renders the launcher on a content page with the flag", () => {
      cy.visit(chatUrl("sample-activity-1"));
      activityPage.getPage(2).click();
      chat.getLauncher().should("be.visible");
    });
  });

  describe("page-level exclusions", () => {
    it("does not render the launcher on the activity intro page", () => {
      // The intro page is currentPage === 0: a real page of the activity, but not a content page to
      // tutor on. Landing here is the default, so no navigation is needed.
      cy.visit(chatUrl("sample-activity-1"));
      activityPage.getPagesHeader().should("be.visible"); // we really are on the intro page
      chat.getLauncher().should("not.exist");
    });

    it("does not render the launcher on the completion page (EXT-7)", () => {
      cy.visit(chatUrl("sample-activity-1"));
      activityPage.getPage(2).click();
      chat.getLauncher().should("be.visible"); // present first, so its absence below is the gate
      // .first(): the completion-page button is rendered in both the top and bottom nav.
      activityPage.getCompletionPage().first().click();
      chat.getLauncher().should("not.exist");
    });

    it("does not render the launcher on a single-page activity (EXT-2)", () => {
      // A single-page layout has no per-page scoping for a conversation to be about.
      cy.visit(chatUrl("sample-activity-single-page-layout"));
      chat.getLauncher().should("not.exist");
    });
  });

  describe("opening and closing the drawer", () => {
    beforeEach(() => {
      cy.visit(chatUrl("sample-activity-1"));
      activityPage.getPage(2).click();
    });

    it("opens the drawer from the launcher and closes it again", () => {
      chat.getSidebar().should("not.exist");
      chat.getLauncher().click();
      chat.getSidebar().should("be.visible");
      chat.getHeader().should("contain", "Ask the Tutor");
      chat.getComposer().should("be.visible");
      // NOT chat-empty: DebugTransport seeds the would-be system prompt as an opening turn, so the
      // empty state never renders in a dry run. The seeded turn is collapsed, so assert the toggle
      // and expand it to reach the dry-run text.
      chat.getDebugBody().should("not.exist");
      chat.getDebugToggle().click();
      chat.getDebugBody().should("contain", "local dry run");

      chat.getCloseButton().click();
      chat.getSidebar().should("not.exist");
      chat.getLauncher().should("be.visible"); // launcher comes back, so the chat is re-openable
    });

    it("swaps the conversation when the student navigates to another page", () => {
      // The transport is re-keyed per activityId + pageId, so navigating away is a hard conversation
      // swap rather than a carried-over thread.
      chat.getLauncher().click();
      chat.getInput().type("scoped to page two{enter}");
      chat.getUserRows().should("contain", "scoped to page two");

      // getNavPageButton, not getPage: [data-cy=activity-page-links] only exists on the intro page,
      // so getPage() cannot move between content pages. sample-activity-1 has exactly two content
      // pages plus a completion page, so index 0 (page one) is the only other page to move to.
      // The panel also re-closes on navigation, hence the second launcher click.
      activityPage.getNavPageButton(0).click();
      chat.getLauncher().click();
      chat.getUserRows().should("not.exist");        // the page-two message did not follow us
      chat.getDebugToggle().should("be.visible");    // a fresh conversation, freshly seeded
    });
  });

  describe("fake assistant", () => {
    beforeEach(() => {
      cy.visit("?activity=sample-activity-1&chat=true&chatDebug=fake");
      activityPage.getPage(2).click();
      chat.getLauncher().click();
    });

    it("answers a plain message with the canned reply", () => {
      chat.getInput().type("what is wind?{enter}");
      chat.getAssistantRows().should("contain", 'You said: "what is wind?". What do you notice?');
    });

    it("shows the labels the tutor points to, with no receipts when no interactive declares targets", () => {
      chat.getInput().type("/highlight{enter}");
      chat.getHighlights().should("contain", "Wind speed").and("contain", "Terrain map");
      chat.getDebugRows().should("not.exist");
    });

    it("refuses an action no interactive on the page declares", () => {
      // `{{}` types a literal brace.
      chat.getInput().type("/action setWind {{}}{enter}");
      chat.getDebugRows().should("have.length", 1);
      chat.getDebugToggle().click();
      chat.getDebugBody().should("contain", "Action setWind: refused (undeclared)");
    });

    it("offers to continue after a failed message, then returns focus to the composer", () => {
      chat.getInput().type("/failed{enter}");
      chat.getRecoveryAction().should("have.text", "Keep going");
      chat.getInput().should("have.attr", "aria-disabled", "true");
      chat.getRecoveryAction().click();
      chat.getRecovery().should("not.exist");
      chat.getInput().should("not.have.attr", "aria-disabled", "true").and("have.focus");
    });

    it("tells the student to tell their teacher for a blocked message, then lets them keep going", () => {
      chat.getInput().type("/blocked{enter}");
      chat.getRecovery().should("contain", "Tell your teacher.");
      chat.getRecoveryAction().should("have.text", "Keep going").click();
      chat.getRecovery().should("not.exist");
    });

    it("words a policy refusal by its code, without showing the code", () => {
      chat.getInput().type("/policy{enter}");
      chat.getRecovery().should("contain", "I can't help with that message. Try asking another way.")
        .and("not.contain", "DEVELOPER_POLICY_BLOCKED");
      chat.getRecoveryAction().should("have.text", "Keep going");
    });
  });
});
