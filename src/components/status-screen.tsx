import React from "react";
import { Footer } from "./activity-introduction/footer";
import { activityClassName } from "../utilities/activity-utils";

// A status message (error or loading) with the page footer below it. These screens have
// no activity to set the layout width, so they use the default fixed width.
export const renderStatusScreen = (content: React.ReactNode) => (
  <div className={activityClassName(false)}>
    {content}
    <Footer project={null} showProjectContent={false} />
  </div>
);
