// Rendered while the page knows no turn handler will come, so its interactives' turns are answered at once.
import { useEffect } from "react";
import { declineTurns } from "../interactive-host/interactive-host";

export const NoTutor = () => {
  useEffect(() => declineTurns(), []);
  return null;
};
