import React from "react";
import { Sequence } from "../../types";
import { Footer } from "../activity-introduction/footer";
import { renderStatusScreen } from "../status-screen";
import { Header } from "../activity-header/header";
import { SequencePageContent } from "../sequence-introduction/sequence-page-content";
import { setQueryValue } from "../../utilities/url-query";
import { setAppBackgroundImage } from "../../utilities/activity-utils";

interface IProps {
  sequence?: Sequence;
  username: string;
  isTeacherPreviewStudent?: boolean;
  onSelectActivity: (page: number) => void;
}

export const SequenceIntroduction: React.FC<IProps> = (props) => {
  const { sequence, username, isTeacherPreviewStudent, onSelectActivity } = props;
  setQueryValue("sequenceActivity", "0");
  const backgroundImage = sequence?.background_image;
  if (backgroundImage) {
    setAppBackgroundImage(backgroundImage);
  }
  return (
    !sequence
    ? renderStatusScreen(<div data-cy="sequence-loading">Loading</div>)
    : <React.Fragment>
        <Header
          fullWidth={false}
          project={sequence.project}
          userName={username}
          isTeacherPreviewStudent={isTeacherPreviewStudent}
          contentName={sequence.display_title || sequence.title || ""}
          showSequence={true}
        />
        {/* Skip-link focus target (WCAG 2.4.1). A plain <div>, not a <main>:
            SequencePageContent already renders its own single <main> landmark,
            so a <main> here would nest landmarks. */}
        <div id="main-content" tabIndex={-1}>
          <SequencePageContent
            sequence={sequence}
            onSelectActivity={onSelectActivity}
          />
        </div>
        <Footer
          project={sequence.project}
          showProjectContent={true}
        />
      </React.Fragment>
  );
};
