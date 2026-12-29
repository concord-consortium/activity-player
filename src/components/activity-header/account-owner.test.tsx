import React from "react";
import { AccountOwner } from "./account-owner";
import { mount } from "enzyme";
import { render, screen } from "@testing-library/react";

describe("AccountOwner component", () => {
  it("renders the user name", () => {
    const wrapper = mount(<AccountOwner userName="Jan Doe" />);
    expect(wrapper.text()).toContain("Jan Doe");
  });

  it("marks the decorative profile icon as hidden from assistive technology", () => {
    const wrapper = mount(<AccountOwner userName="Jan Doe" />);
    const icon = wrapper.find("test-file-stub");
    expect(icon.length).toBe(1);
    expect(icon.prop("aria-hidden")).toBe("true");
  });

  it("adds (LM) with a tooltip for a teacher's Learner Mode account", () => {
    const { container } = render(<AccountOwner userName="Pat Teacher" isTeacherPreviewStudent={true} />);
    expect(container.querySelector(".account-owner-name")).toHaveTextContent(/^Pat Teacher \(LM\)$/);
    expect(screen.getByTitle("Learner Mode user").tagName).toBe("ABBR");
    expect(screen.getByTitle("Learner Mode user")).toHaveTextContent(/^LM$/);
  });

  it("shows only the name otherwise", () => {
    const { container } = render(<AccountOwner userName="Sam Student" />);
    expect(container.querySelector(".account-owner-name")).toHaveTextContent(/^Sam Student$/);
    expect(container.querySelector("abbr")).toBeNull();
  });
});
