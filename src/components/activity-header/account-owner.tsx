import React from "react";
import AccountOwnerIcon from "../../assets/svg-icons/account-circle-icon.svg";
import { LearnerModeTag } from "../learner-mode-tag";

import "./account-owner.scss";

interface IProps {
  userName: string;
  isTeacherPreviewStudent?: boolean;
}
export class AccountOwner extends React.PureComponent <IProps> {
  render() {
    const { userName, isTeacherPreviewStudent } = this.props;
    return (
      <div className="account-owner" data-cy="account-owner">
        <AccountOwnerIcon className="icon" aria-hidden="true" focusable="false" />
        <div className="account-owner-name">
          {userName}
          {isTeacherPreviewStudent && <LearnerModeTag />}
        </div>
      </div>
    );
  }
}
