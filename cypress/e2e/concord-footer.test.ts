import ActivityPage from "../support/elements/activity-page";

const activityPage = new ActivityPage;

// Every page of this activity has a responsive layout, so its content pages are full width.
const kResponsiveActivity = "?activity=sample-activity-responsive-layout&preview";

const kLinks = [
  { name: "Terms of Use", url: "https://concord.org/terms-of-use/" },
  { name: "Privacy Policy", url: "https://concord.org/privacy-policy/" },
  { name: "Licensing", url: "https://concord.org/licensing/" }
];

const checkConcordFooter = () => {
  const year = new Date().getFullYear();
  activityPage.getConcordFooter().should("have.length", 1);
  activityPage.getConcordFooterCopyright().should("have.text", `© ${year} The Concord Consortium, Inc.`);
  activityPage.getConcordFooter().find("ul li a").should("have.length", kLinks.length).each(($a, i) => {
    expect($a.attr("href")).to.equal(kLinks[i].url);
    expect($a.attr("target")).to.equal("_blank");
    expect($a.attr("rel")).to.equal("noopener noreferrer");
  });
  activityPage.getVersionInfo().should("have.length", 1);
};

context("Concord footer", () => {
  beforeEach(() => {
    cy.visit(kResponsiveActivity);
  });

  it("shows the Concord line on the home page, a content page, and the completion page", () => {
    cy.log("home page");
    checkConcordFooter();
    activityPage.getFooter().find("[data-cy=project-footer]").should("exist");

    cy.log("content page");
    activityPage.getNavPage(1).click();
    activityPage.getActivity().should("have.class", "responsive");
    checkConcordFooter();
    activityPage.getFooter().find("[data-cy=project-footer]").should("not.exist");

    cy.log("completion page");
    activityPage.clickCompletionPageButton();
    cy.get("[data-cy=completion-page-content]").should("exist");
    checkConcordFooter();
    activityPage.getFooter().find("[data-cy=project-footer]").should("not.exist");
  });

  it("hides the new-tab text from view but keeps it in each link's accessible name", () => {
    activityPage.getConcordFooter().find("ul li a").each(($a, i) => {
      // The accessible name of a link is its text content, including visually hidden text.
      expect($a.text()).to.equal(`${kLinks[i].name} (opens in a new tab)`);
      const hidden = $a.find(".visually-hidden");
      expect(hidden).to.have.length(1);
      expect(hidden.attr("aria-hidden")).to.equal(undefined);
      const style = getComputedStyle(hidden[0]);
      expect(style.display).to.not.equal("none");
      expect(style.visibility).to.equal("visible");
      const rect = hidden[0].getBoundingClientRect();
      expect(rect.width, "hidden width").to.be.at.most(1);
      expect(rect.height, "hidden height").to.be.at.most(1);
    });
  });

  describe("wrapping layouts", () => {
    const layouts = [
      { viewportWidth: 1200, name: "one row", firstLinkBorder: true, otherLinkBorders: true },
      { viewportWidth: 700, name: "three lines", firstLinkBorder: false, otherLinkBorders: true },
      { viewportWidth: 320, name: "one item per line", firstLinkBorder: false, otherLinkBorders: false }
    ];

    layouts.forEach(({ viewportWidth, name, firstLinkBorder, otherLinkBorders }) => {
      it(`uses the ${name} layout at a ${viewportWidth}px viewport`, () => {
        cy.viewport(viewportWidth, 1000);
        activityPage.getNavPage(1).click();
        activityPage.getActivity().should("have.class", "responsive");

        activityPage.getFooter().should(($footer) => {
          expect($footer[0].scrollWidth, "footer has no horizontal overflow").to.be.at.most($footer[0].clientWidth);
        });
        activityPage.getConcordFooter().find("li").should("have.length", kLinks.length).then(($lis) => {
          const borderWidth = (li: HTMLElement) => parseFloat(getComputedStyle(li).borderLeftWidth);
          expect(borderWidth($lis[0]) > 0, "first link has a pipe").to.equal(firstLinkBorder);
          $lis.slice(1).each((_i, li) => {
            expect(borderWidth(li) > 0, "other links have pipes").to.equal(otherLinkBorders);
          });
        });
      });
    });
  });
});
