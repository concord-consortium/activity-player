// Longer than the slowest path from click to page change: a page change waits up to 20s for each
// interactive's state (kInteractiveStateRequestTimeout), then shows the error notification for
// another 3s (PageChangeNotificationErrorTimeout) before navigating away. A slow interactive
// delays the wait below rather than failing it.
const kPageChangeTimeout = 30000;

// Both the top and bottom nav render [data-cy=nav-pages-button], so a page button has to be picked
// within one nav: :eq(index) across both walks into the bottom nav once index passes the top nav's
// last button. Only the aria-label tells the two apart; data-cy=activity-nav-header is on both.
const kTopNavPageButtons = 'nav[aria-label="Page navigation"] [data-cy=nav-pages-button]';

class ActivityPage {
  getActivity() {
    return cy.get("[data-cy=activity]");
  }
  getPage(num) {
    return cy.get("[data-cy=activity-page-links]").contains(num);
  }
  getHomeButton() {
    return cy.get("[data-cy=home-button]");
  }
  getNavPage(num) {
    return cy.get("[data-cy=nav-pages]").contains(num);
  }
  getCompletionPage() {
    return cy.get("[data-cy=nav-pages-completion-page-button]");
  }
  getPreviousPageButton() {
    return cy.get("[data-cy=previous-page-button");
  }
  getNextPageButton() {
    return cy.get("[data-cy=next-page-button");
  }
  getSidebarTab() {
    return cy.get("[data-cy=sidebar-tab]");
  }
  getSidebarContent() {
    return cy.get("[data-cy=sidebar-content");
  }
  getSidebarCloseButton() {
    return cy.get("[data-cy=sidebar-close-button");
  }
  getHeader() {
    return cy.get("[data-cy=activity-header]");
  }
  getSecondaryEmbeddable(type) {
    //types=["image-question","text-box","multiple-choice-question","open-response-question",
    //      "labbook-question", "iframe-interactive-question","image-video-interactive", ]
    return cy.get("[data-cy="+type+"]");
  }
  getModalDialogMessage() {
    return cy.get("[data-cy=modal-dialog-label]");
  }
  getModalDialogClose() {
    return cy.get("[data-cy=modal-dialog-close]");
  }
  getCollapsibleHeader() {
    return cy.get("[data-cy=collapsible-header]");
  }
  getActivityNavHeader() {
    return cy.get("[data-cy=activity-nav-header]");
  }
  getNavPageButton(index, options) {
    // One query rather than .eq(index), so a timeout in options governs the caller's assertion:
    // a .eq() in between takes its own, and the wait silently reverts to defaultCommandTimeout.
    return cy.get(`${kTopNavPageButtons}:eq(${index})`, options);
  }
  // A page change is finished when the nav marks that page current. Gate every navigation on
  // this: nav-pages drops a click that arrives while a page change is still in progress, and
  // page content selectors match the outgoing page, so a test that clicks again too early goes
  // on asserting against the page it never left. `index` is a button position, which is the
  // page number only until an activity has more pages than the nav shows buttons for.
  verifyCurrentPage(index) {
    return this.getNavPageButton(index, { timeout: kPageChangeTimeout })
      .should("have.attr", "aria-current", "page")
      // aria-current comes from the currentPage prop and the disabled class from the state that
      // drops clicks, so assert both: the second is what makes the next click land.
      .and("not.have.class", "disabled");
  }
  //Header
  getHeaderActivityTitle() {
    return cy.get('[data-cy=activity-title]');
  }
  getAccountOwnerName() {
    return cy.get('.account-owner-name');
  }
  getPageButton() {
    return this.getNavPageButton(0);
  }
  clickPageButton(index){
    this.getNavPageButton(index).click();
  }
  clickHomePage() {
    return cy.get('[data-cy=home-button]').eq(0).click();
  }
  clickNextPageArrow() {
    return cy.get('[data-cy=next-page-button]').eq(0).click();
  }
  clickCompletionPageButton() {
    return cy.get('[data-cy=nav-pages-completion-page-button]').eq(0).click();
  }
  //Footer
  getFooter() {
    return cy.get('[data-cy=footer]');
  }
  getConcordFooter() {
    return cy.get('[data-cy=concord-footer]');
  }
  getConcordFooterCopyright() {
    return this.getConcordFooter().find('.concord-footer-copyright');
  }
  getVersionInfo() {
    return cy.get('[data-cy=version-info]');
  }
  // Home Page
  getActivitySummary() {
    return cy.get('[data-cy=activity-summary]');
  }
  getActivityTitle() {
    return this.getActivitySummary().find('h1 div');
  }
  getIntroText() {
    return this.getActivitySummary().find('.activity-content.intro-txt p');
  }
  getEstimatedTime() {
    return this.getActivitySummary().find('[data-cy=estimated-time] .estimate');
  }
  getPagesHeader() {
    return cy.get('[data-cy=activity-page-links] .pages div');
  }
  getPageItemNo() {
    return cy.get('[data-cy=activity-page-links] .page-item span').eq(0);
  }
  getPageItemLink() {
    return cy.get('[data-cy=activity-page-links] .page-item span').eq(1);
  }
  clickPageItem(index) {
    return cy.get('[data-cy=activity-page-links] .page-item').eq(index).click();
  }

  getPageContent() {
    return cy.get('[data-cy=page-content]');
  }
  getPageContentHeader() {
    return this.getPageContent().find('.name  div');
  }
  verifyPageContentHeader(header) {
    return this.getPageContent().find('.name  div').should("contain", header);
  }
  getInteractive() {
    return cy.get('[data-cy=managed-interactive]');
  }
  getQuestionHeader() {
    return this.getInteractive().find('.header div').eq(0);
  }
  verifyQuestionHeader(header) {
    this.getQuestionHeader().should("contain", header);
  }
  getRuntimeContainer() {
    return cy.get('.runtime-container');
  }
  getHintIcon() {
    return this.getInteractive().find('[data-cy=open-hint]');
  }
  openHint() {
    this.getInteractive().find('[data-cy=open-hint]').eq(0).click();
  }
  getHintText() {
    return this.getInteractive().find('.hint.question-txt');
  }
  // Returns the hint icon (if any) within the given interactive. The icon is rendered by the
  // externally-hosted interactive only after its iframe loads, so we rely on Cypress's normal
  // retry (no { timeout: 0 }) to let ".should('exist')" call sites wait for it to appear.
  // ".should('not.exist')" call sites still pass immediately when the icon is absent, so they
  // are not slowed down.
  hasHintIcon(interactive) {
    return cy.wrap(interactive).find('[data-cy=open-hint]');
  }
  verifyHiddenQuestionNumberInteractive() {
    return cy.get('[data-cy="managed-interactive"]').should('not.exist');
  }

  //Alert Dialog
  verifyAlertDialog() {
    cy.get('.ReactModal__Content--after-open.modal-dialog').should("exist");
  }
  getModalDialogHeader() {
    return cy.get('[data-cy=modal-dialog-header]');
  }
  getModalDialogLabel() {
    return cy.get('[data-cy=modal-dialog-label]');
  }
  clickCloseButton() {
    cy.get('[data-cy=modal-dialog-close]').click();
  }

  //Text Block
  getTextBlockName() {
    return cy.get('[data-cy=text-box] .text-name');
  }
  getTextBlockContent() {
    return cy.get('[data-cy=text-box] .content');
  }

  //Summary Page
  getProgressText() {
    return cy.get('[data-cy=progress-text]');
  }
  getSummaryActivityTitle() {
    return cy.get('.summary-of-work .activity-title');
  }
  getSummaryTableHead() {
    return cy.get('[data-cy=summary-table] thead tr div').eq(0);
  }
  getSummaryTableRow() {
    return cy.get('[data-cy=summary-table-row] td div').eq(0);
  }
  getOrText() {
    return cy.get('.exit-button span');
  }
  getExitTextButton() {
    return cy.get('.exit-button .textButton');
  }

  //Read Aloud
  getReadAloudToggle() {
    return cy.get('#label-read_aloud_toggle');
  }
  clickReadAloudToggle() {
    cy.get('[data-cy=toggle] input').click();
  }

  //Sequence Home Page
  getSequenceActivityTitle() {
    return cy.get('[data-cy=activity-title]');
  }
  getSequenceContent() {
    return cy.get('[data-cy=sequence-page-content]');
  }
  getSequenceTitle() {
    return this.getSequenceContent().find('.sequence-title div');
  }
  getSequenceDescription() {
    return this.getSequenceContent().find('.description');
  }
  getSequenceEstimate() {
    return this.getSequenceContent().find('.estimate');
  }
  getSequenceThumb() {
    return this.getSequenceContent().find('.name div').eq(1);
  }
  clickSequenceThumb(index) {
    return this.getSequenceContent().find('.name div').eq(index).click();
  }
}
export default ActivityPage;
