import ActivityPage from "../support/elements/activity-page";
import { getInIframe } from "../support/elements/iframe";

const activityPage = new ActivityPage;

context("Test the overall app", () => {
  before(() => {
    cy.visit("?activity=sample-activity-multiple-layout-types&preview");
    activityPage.getPage(2).click();
  });
  describe("URL",() => {
    it("Test the overall app",()=>{
      cy.log("verify URL does not include sequenceActivity param");
      cy.url().should("not.contain", "sequenceActivity");

      cy.log("verify sidebar opens");
      const content="Lorem ipsum dolor sit amet, consectetur adipiscing elit.";
      activityPage.getSidebarTab().click();
      // Split assertions onto separate statements so each re-queries the element. Chaining
      // .should().and() reuses one subject, which detaches from the DOM when the sidebar
      // re-renders between the two assertions, causing intermittent "subject is no longer
      // attached to the DOM" failures.
      activityPage.getSidebarContent().should("be.visible");
      activityPage.getSidebarContent().should("contain", content);

      cy.log("verify sidebar closes when tab is clicked");
      activityPage.getSidebarTab().click();
      activityPage.getSidebarContent().should("not.be.visible");

      cy.log("verify sidebar closes when the close button is clicked");
      activityPage.getSidebarTab().click();
      activityPage.getSidebarContent().should("be.visible");
      activityPage.getSidebarCloseButton().click();
      activityPage.getSidebarContent().should("not.be.visible");

      cy.log("verify opening the dialog moves focus to its heading");
      activityPage.getSidebarTab().click();
      activityPage.getSidebarContent().should("be.visible");
      // Initial focus lands on the dialog heading so a screen reader announces the
      // dialog name; the heading sits within the panel, so focus is trapped inside.
      cy.focused().should("have.attr", "data-cy", "sidebar-title");
      cy.focused().closest("[data-cy=sidebar-panel]").should("exist");

      cy.log("verify the open dialog makes background content inert for AT/pointer");
      // Siblings of the sidebar container (header, activity content, footer) are
      // marked inert + aria-hidden while the dialog is open so AT can't reach them.
      cy.get("#expandable-container").siblings().first().should("have.attr", "inert");
      cy.get("#expandable-container").siblings().first().should("have.attr", "aria-hidden", "true");

      cy.log("verify Escape closes the dialog and returns focus to the trigger");
      cy.focused().type("{esc}");
      activityPage.getSidebarContent().should("not.be.visible");
      cy.focused().should("have.attr", "data-cy", "sidebar-tab");
      // Background is interactive again once the dialog closes.
      cy.get("#expandable-container").siblings().first().should("not.have.attr", "inert");

      cy.log("verify clicking the overlay closes the dialog");
      activityPage.getSidebarTab().click();
      activityPage.getSidebarContent().should("be.visible");
      cy.get("[data-cy=sidebar-overlay]").click("topLeft");
      activityPage.getSidebarContent().should("not.be.visible");

      cy.log("Info/Assess (secondary embeddables)");
      cy.log("verify textbox");
      activityPage.getNavPage(3).click();
      cy.wait(1);
      activityPage.getSecondaryEmbeddable("text-box").eq(1).scrollIntoView();
      activityPage.getSecondaryEmbeddable("text-box").eq(1).should("be.visible");
      activityPage.getSecondaryEmbeddable("text-box").eq(1).should("contain", "Duis vitae ultrices augue, eu fermentum elit.");

      cy.log("verify collapsible column");
      activityPage.getNavPage(2).click();
      // The trigger is a semantic disclosure button: aria-expanded tracks the open state and
      // aria-controls references the panel it shows/hides (AP-95).
      activityPage.getCollapsibleHeader().should("have.prop", "tagName", "BUTTON");
      activityPage.getCollapsibleHeader().should("have.attr", "aria-controls");
      activityPage.getCollapsibleHeader().should("contain", "Hide");
      activityPage.getCollapsibleHeader().should("have.attr", "aria-expanded", "true");
      activityPage.getCollapsibleHeader().click();
      // Clicking the header re-renders it (class + label both change), so keep each assertion
      // on its own statement to re-query and avoid asserting against a detached element.
      activityPage.getCollapsibleHeader().should("have.class", "collapsed");
      activityPage.getCollapsibleHeader().should("contain", "Show");
      activityPage.getCollapsibleHeader().should("have.attr", "aria-expanded", "false");
      activityPage.getCollapsibleHeader().click();
      activityPage.getCollapsibleHeader().should("have.not.class", "collapsed");
      activityPage.getCollapsibleHeader().should("contain", "Hide");
      activityPage.getCollapsibleHeader().should("have.attr", "aria-expanded", "true");

      cy.log("Required questions");
      cy.log("verify locked navigation");
      activityPage.getNavPage(6).click();
      cy.wait(1000);
      activityPage.getNavPage(7).should("have.class", "disabled");
      activityPage.getNavPage(7).click();
      cy.wait(1000);
      activityPage.getModalDialogMessage().should("have.length", 1);
      activityPage.getModalDialogClose().click();
      activityPage.getModalDialogMessage().should("have.length", 0);

      cy.log("First and last page");
      cy.log("verify arrow navigation is disabled when on the first or last page");
      activityPage.getHomeButton().eq(1).click();
      cy.wait(1000);
      activityPage.getPreviousPageButton().should("have.class", "last-page");
      activityPage.getCompletionPage().eq(0).click();
      cy.wait(1000);
      activityPage.getNextPageButton().should("have.class", "last-page");
    });
  });
  describe("Question Interactives",()=>{
    it("verify we can load a managed interactive",()=>{
      cy.visit("?activity=sample-activity-1&preview");
      activityPage.getNavPage(2).click();
      getInIframe("body", "[data-cy=choices-container]").should("be.visible");
    });
  });
  describe("Reset buttons",()=>{
    it("verify we can load an iFrame interactive that has a reset button",()=>{
      cy.visit("?activity=sample-activity-1100px&preview");
      activityPage.getNavPage(1).click();
      cy.get("[data-cy=reset-button]").scrollIntoView().should("be.visible");
    });
    it("verify some iFrame interactives may not have a reset button",()=>{
      cy.visit("?activity=sample-activity-1100px&preview");
      activityPage.getNavPage(2).click();
      cy.get("[data-cy=reset-button]").should("not.exist");
    });
  });
  describe("Hidden pages",()=>{
    it("verify hidden content",()=>{
      cy.visit("?activity=sample-activity-hidden-content&preview");
      activityPage.getNavPage(2).click();
      cy.wait(500);
      cy.get("[data-cy=text-box]").should("contain", "This is the 3rd activity page.");
    });
  });
});

context("Test the teacher edition plugin", () => {
  describe("text page 1 teacher edition features", () => {
    before(() => {
      cy.visit("?mode=teacher-edition&activity=sample-activity-plugins");
      cy.wait(1000);
      activityPage.getPage(1).click();
    });
    it("text page 1 teacher edition", () => {
      cy.log("should show teacher edition banner");
      cy.get(".teacher-edition-banner").should("be.visible");

      cy.log("should have the right number of decorated interactives and window shades");
      cy.get(".question-wrapper--questionWrapper--TETipsPluginV1").should("have.length", 3);
      cy.get(".window-shade--windowShade--TETipsPluginV1").should("have.length", 1);
    });
  });
  describe("text page 2 teacher edition features", () => {
    before(() => {
      cy.visit("?mode=teacher-edition&activity=sample-activity-plugins");
      cy.wait(1000);
      activityPage.getPage(2).click();
    });
    it("text page 2 teacher edition", () => {
      cy.log("should show teacher edition banner");
      cy.get(".teacher-edition-banner").should("be.visible");

      cy.log("should have the right number of window shades");
      cy.get(".window-shade--windowShade--TETipsPluginV1").should("have.length", 4);
    });
  });
});

context("Test fixed width settings", () => {
  it("defaults to 1100px", () => {
    cy.visit("?activity=sample-activity-multiple-layout-types&preview");
    activityPage.getPage(6).click();
    activityPage.getActivity()
      .should("be.visible")
      .and("have.length", 1)
      .and("have.class", "fixed-width-1100px");
    activityPage.getActivity()
      .first()
      .invoke("css", "width")
      .then(str => parseInt(str as unknown as string, 10))
      .should("eq", 1100);
  });

  it("shows responsive if a section in the page is responsive", () => {
    cy.visit("?activity=sample-activity-multiple-layout-types&preview");
    activityPage.getPage(2).click();
    // The activity is taller than the viewport, so its center can be below the bottom edge
    // and "be.visible" fails. The class checks use "exist", and the page title shows
    // that the activity is visible.
    activityPage.getActivity()
      .should("exist")
      .and("have.length", 1)
      .and("have.class", "responsive")
      .and("have.not.class", "fixed-width-1100px");
    activityPage.getPageContentHeader().should("be.visible");
  });

  it("uses 960px for iPad friendly activities", () => {
    cy.visit("?activity=sample-activity-ipad-friendly&preview");
    activityPage.getPage(2).click();
    activityPage.getActivity()
      .should("be.visible")
      .and("have.length", 1)
      .and("have.class", "fixed-width-ipad-friendly");
    activityPage.getActivity()
      .first()
      .invoke("css", "width")
      .then(str => parseInt(str as unknown as string, 10))
      .should("eq", 960);
  });
});
