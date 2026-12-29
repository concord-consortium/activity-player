import React from "react";
import { DynamicText } from "@concord-consortium/dynamic-text";

import { Project } from "../../types";
import { AccountOwner } from "./account-owner";
import { Logo } from "./logo";
import SequenceBackIcon from "../../assets/svg-icons/arrow-back-icon.svg";

import "./header.scss";

interface IProps {
  fullWidth?: boolean;
  project?: Project | null;
  userName: string;
  isTeacherPreviewStudent?: boolean;
  contentName: string;
  showSequence?: boolean;
  onShowSequence?: () => void;
}

export class Header extends React.PureComponent<IProps> {
  render() {
    const ccLogoLink = "https://concord.org/";
    const { fullWidth, project, userName, isTeacherPreviewStudent, showSequence, onShowSequence } = this.props;
    const logo = project?.logo_ap;
    const projectURL = project?.url || ccLogoLink;
    const projectTitle = project?.title;
    return (
      <header className={`activity-header ${showSequence ? "in-sequence" : ""}`} data-cy="activity-header">
        <div className={`inner ${fullWidth ? "full" : ""}`}>
          <div className="header-left">
            <Logo logo={logo} url={projectURL} title={projectTitle} />
            <div className="separator" />
          </div>
          <div className="header-center">
            <div className={`title-container ${showSequence && onShowSequence ? "link" : ""}`} onClick={onShowSequence}>
              {showSequence && onShowSequence && <SequenceBackIcon className="sequence-icon" aria-hidden="true" focusable="false" />}
              {showSequence && onShowSequence ? this.renderContentTitle() : <DynamicText>{this.renderContentTitle()}</DynamicText>}
            </div>
          </div>
          <div className="header-right">
            <AccountOwner userName={userName} isTeacherPreviewStudent={isTeacherPreviewStudent} />
          </div>
        </div>
      </header>
    );
  }

  private renderContentTitle = () => {
    const { contentName, showSequence } = this.props;
    return (
      <div className="activity-title" data-cy ="activity-title">
        {`${showSequence ? "Sequence:" : "Activity:"} ${contentName}`}
      </div>
    );
  }
}
