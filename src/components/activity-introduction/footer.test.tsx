import React from "react";
import { Footer } from "./footer";
import { shallow } from "enzyme";
import { render, screen } from "@testing-library/react";

describe("Footer component", () => {
  const byCy = (dataCy: string) => document.querySelector(`[data-cy="${dataCy}"]`);

  const aboutText = "This is a test project.";
  const collaboratorsText = "This project is a collaboration.";
  const collaboratorsImageUrl = "https://concord.org/collaborator-logos.png";
  const fundersImageUrl = "https://concord.org/funder-logos.png";
  const copyrightText = "All project content is licensed under a Creative Commons Attribution-NonCommercial 4.0 International license.";
  const copyrightImageUrl = "https://concord.org/copyright-image.png";
  const contactText = "For more information, please email test@concord.org.";
  const footerText = "This is text about the project saved in the deprecated footer field.";
  const logoAp = "https://static.concord.org/projects/logos/ap/project-logo.png";
  const logoLara = "https://static.concord.org/projects/logos/lara/project-logo.png";
  const projectKey = "test-project";
  const projectTitle = "Test project";
  const projectUrl = "https://concord.org/test-project";

  const project = {
    about: aboutText,
    collaborators: collaboratorsText,
    collaborators_image_url: collaboratorsImageUrl,
    contact_email: contactText,
    copyright: copyrightText,
    copyright_image_url: copyrightImageUrl,
    footer: footerText,
    funders_image_url: fundersImageUrl,
    logo_ap: logoAp,
    logo_lara: logoLara,
    project_key: projectKey,
    title: projectTitle,
    url: projectUrl
  };

  const connectedBioProject = {
    about: null,
    collaborators: null,
    collaborators_image_url: null,
    contact_email: null,
    copyright: null,
    copyright_image_url: "",
    footer: "This ConnectedBio activity was developed with a grant from the National Science Foundation (DRL-1620910) in collaboration with Michigan State University.",
    funders_image_url: null,
    logo_ap: "https://static.concord.org/projects/logos/ap/connectedbio-logo.png",
    logo_lara: "https://static.concord.org/projects/logos/lara/connectedbio-logo.png",
    project_key: "connectedbio",
    title: "ConnectedBio",
    url: "https://concord.org/connectedbio"
  };

  const emptyProject = {
    ...connectedBioProject,
    footer: null,
    copyright: null,
    collaborators: null,
    contact_email: null
  };

  it("renders copyright and collaborator content when values are present instead of the deprecated footer value", () => {
    const wrapper = shallow(<Footer project={project} showProjectContent={true} />);
    expect(wrapper.text()).toContain(collaboratorsText);
    expect(wrapper.html()).toContain(collaboratorsImageUrl);
    expect(wrapper.html()).toContain(fundersImageUrl);
    expect(wrapper.text()).toContain(copyrightText);
    expect(wrapper.html()).toContain(copyrightImageUrl);
    expect(wrapper.text()).toContain(contactText);
    expect(wrapper.text()).not.toContain(footerText);
  });
  it("renders footer text when copyright and collaborator content values are not present", () => {
    // Uses ConnectedBio because it has the simplest text
    const cBioFooterText = "This ConnectedBio activity was developed with a grant from the National Science Foundation (DRL-1620910) in collaboration with Michigan State University.";
    const wrapper = shallow(<Footer project={connectedBioProject} showProjectContent={true} />);
    expect(wrapper.text()).toContain(cBioFooterText);
  });
  it("always renders the Concord line, with or without a project", () => {
    const { rerender } = render(<Footer project={project} showProjectContent={true} />);
    expect(byCy("concord-footer")).toBeInTheDocument();
    rerender(<Footer project={null} showProjectContent={false} />);
    expect(byCy("concord-footer")).toBeInTheDocument();
  });
  it("puts the Concord line after the project content", () => {
    render(<Footer project={project} showProjectContent={true} />);
    const footer = screen.getByRole("contentinfo");
    expect(footer.children).toHaveLength(2);
    expect(footer.children[0]).toHaveAttribute("data-cy", "project-footer");
    expect(footer.children[1]).toHaveAttribute("data-cy", "concord-footer");
  });
  it("hides the project content when showProjectContent is false", () => {
    render(<Footer project={project} showProjectContent={false} />);
    expect(byCy("project-footer")).not.toBeInTheDocument();
    expect(screen.queryByText(copyrightText)).not.toBeInTheDocument();
    expect(byCy("concord-footer")).toBeInTheDocument();
  });
  it("renders only the Concord line, with no default text, when no project is specified", () => {
    render(<Footer project={null} showProjectContent={true} />);
    expect(byCy("project-footer")).not.toBeInTheDocument();
    expect(screen.queryByText(/Creative Commons/)).not.toBeInTheDocument();
    expect(screen.getByRole("contentinfo").children).toHaveLength(1);
  });
  it("renders only the Concord line when the project has no footer fields", () => {
    render(<Footer project={emptyProject} showProjectContent={true} />);
    expect(byCy("project-footer")).not.toBeInTheDocument();
    expect(screen.getByRole("contentinfo").children).toHaveLength(1);
  });
  it("renders only the contact line and the Concord line when the project has only a contact email", () => {
    render(<Footer project={{ ...emptyProject, contact_email: "test@concord.org" }} showProjectContent={true} />);
    const projectFooter = byCy("project-footer") as HTMLElement;
    expect(projectFooter).toHaveTextContent("For more information, please email test@concord.org.");
    expect(projectFooter.children).toHaveLength(1);
    expect(projectFooter.children[0]).toHaveClass("footer-text-contact");
    expect(byCy("concord-footer")).toBeInTheDocument();
  });
  it("exposes a contentinfo landmark", () => {
    render(<Footer project={null} showProjectContent={false} />);
    expect(screen.getByRole("contentinfo")).toBeInTheDocument();
  });
});
