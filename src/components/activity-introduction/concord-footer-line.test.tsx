import React from "react";
import { render, screen, within } from "@testing-library/react";
import { ConcordFooterLine } from "./concord-footer-line";

describe("ConcordFooterLine component", () => {
  afterEach(() => {
    jest.useRealTimers();
    delete (window as any).__appVersionInfo;
  });

  it("shows the copyright with the current year", () => {
    const currentYear = new Date().getFullYear();
    render(<ConcordFooterLine />);
    expect(screen.getByText(`© ${currentYear} The Concord Consortium, Inc.`)).toBeInTheDocument();
  });

  it("updates the year when the date changes", () => {
    jest.useFakeTimers().setSystemTime(new Date("2031-06-15T12:00:00Z"));
    render(<ConcordFooterLine />);
    expect(screen.getByText("© 2031 The Concord Consortium, Inc.")).toBeInTheDocument();
  });

  it("shows a list of three links that open in a new tab", () => {
    render(<ConcordFooterLine />);
    const list = screen.getByRole("list");
    expect(list).toHaveAttribute("role", "list");
    const links = within(list).getAllByRole("link");
    expect(links).toHaveLength(3);

    const expected = [
      { name: "Terms of Use", url: "https://concord.org/terms-of-use/" },
      { name: "Privacy Policy", url: "https://concord.org/privacy-policy/" },
      { name: "Licensing", url: "https://concord.org/licensing/" }
    ];
    expected.forEach(({ name, url }, i) => {
      expect(links[i]).toHaveAttribute("href", url);
      expect(links[i]).toHaveAttribute("target", "_blank");
      expect(links[i]).toHaveAttribute("rel", "noopener noreferrer");
      expect(links[i]).toHaveAccessibleName(`${name} (opens in a new tab)`);
    });
  });

  it("shows the version text", () => {
    (window as any).__appVersionInfo = "Version 2.19.0 (5257e76)";
    render(<ConcordFooterLine />);
    expect(screen.getByText("Version 2.19.0 (5257e76)")).toHaveAttribute("data-cy", "version-info");
  });

  it("shows a placeholder when there is no version text", () => {
    render(<ConcordFooterLine />);
    expect(screen.getByText("(No Version Info)")).toHaveAttribute("data-cy", "version-info");
  });
});
