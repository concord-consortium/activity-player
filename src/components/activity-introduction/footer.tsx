import React from "react";
import { Project } from "../../types";
import { renderHTML } from "../../utilities/render-html";
import { ConcordFooterLine } from "./concord-footer-line";

import "./footer.scss";

interface IProps {
  project?: Project | null;
  // True on the home page, in single-page activities, and on the sequence home page.
  showProjectContent: boolean;
}

interface ICollaboratorsContentProps {
  collaborators: string;
  collaboratorsImageUrl: string | null;
  fundersImageUrl: string | null;
  projectTitle: string | null;
}

interface ICopyrightContentProps {
  copyright: string;
  copyrightImageUrl: string | null;
  projectTitle: string | null;
}

export class Footer extends React.PureComponent<IProps> {
  render() {
    const { project, showProjectContent } = this.props;
    const projectContent = showProjectContent && project ? this.buildProjectContent(project) : null;

    return (
      <footer className="footer" data-cy="footer">
        {projectContent &&
          <div className="footer-text" data-cy="project-footer">{projectContent}</div>}
        <ConcordFooterLine />
      </footer>
    );
  }

  private buildProjectContent = (project: Project) => {
    const projectHasFooterContent = project.footer || project.copyright || project.collaborators;
    const mainFooterContent = projectHasFooterContent ? this.buildMainFooterContent(project) : null;
    const contactEmail = project.contact_email;
    const contactContent = contactEmail ? this.buildContactContent(contactEmail) : null;

    if (!mainFooterContent && !contactContent) return null;

    return (
      <>
        {mainFooterContent}
        {contactContent}
      </>
    );
  };

  private buildMainFooterContent = (project: Project) => {
    const deprecatedFooter = project.footer;
    const copyright = project.copyright;
    const copyrightImageUrl = project.copyright_image_url;
    const collaborators = project.collaborators;
    const collaboratorsImageUrl = project.collaborators_image_url;
    const fundersImageUrl = project.funders_image_url;
    const projectTitle = project.title;
    const copyrightContent = copyright ? this.buildCopyrightContent({copyright, copyrightImageUrl, projectTitle}) : null;
    const collaboratorsContent = collaborators ? this.buildCollaboratorsContent({collaborators, fundersImageUrl, collaboratorsImageUrl, projectTitle}) : null;
    const useDeprecatedFooter = deprecatedFooter && !copyrightContent && !collaboratorsContent;

    return (
      <>
        {useDeprecatedFooter && renderHTML(deprecatedFooter)}
        {copyrightContent}
        {collaboratorsContent}
      </>
    );
  }

  private buildCollaboratorsContent = (props: ICollaboratorsContentProps) => {
    const { collaborators, fundersImageUrl, collaboratorsImageUrl, projectTitle } = props;
    return (
      <>
        <div className="footer-text-collaborators">
          {fundersImageUrl && <img className="funder" src={fundersImageUrl} alt={`${projectTitle || ""} Funder Logo(s)`} />}
          {renderHTML(collaborators)}
        </div>
        {collaboratorsImageUrl && <div className="footer-text-collaborators-image"><img src={collaboratorsImageUrl} alt={`${projectTitle || ""} Collaborator Logo(s)`} /></div>}
      </>
    );
  };

  private buildCopyrightContent = (props: ICopyrightContentProps) => {
    const { copyright, copyrightImageUrl, projectTitle } = props;
    return (
      <div className="footer-text-copyright">
        {copyrightImageUrl && <img className="copyright" src={copyrightImageUrl} alt={`${projectTitle} Copyright/License`} />}
        {renderHTML(copyright)}
      </div>
    );
  };

  private buildContactContent = (contactEmail: string) => {
    return (
      <div className="footer-text-contact">
        For more information, please email <a href={`mailto:${contactEmail}`} title="Contact Us">{contactEmail}</a>.
      </div>
    );
  };
}
