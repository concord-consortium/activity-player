import React from "react";
import { IdleWarning } from "./idle-warning";
import { shallow, mount } from "enzyme";
import { act } from "react-dom/test-utils";
import { render, screen } from "@testing-library/react";

describe("IdleWarning component", () => {
  describe("when user is logged in", () => {
    const getProps = () => ({
      username: "test user",
      onTimeout: jest.fn(),
      onContinue: jest.fn(),
      onExit: jest.fn(),
      timeout: 2 * 60 * 1000,
      anonymous: false
    });

    it("renders user name and remaining time", () => {
      const props = getProps();
      const wrapper = shallow(<IdleWarning {...props} />);
      expect(wrapper.find('[data-cy="idle-warning"]').length).toBe(1);
      expect(wrapper.text()).toContain(props.username);
      expect(wrapper.text()).toContain("2 minutes");
      expect(wrapper.text()).toContain("and 0 seconds");
    });

    describe("with fake timers", () => {
      beforeEach(() => {
        jest.useFakeTimers();
      });

      afterEach(() => {
        jest.useRealTimers();
      });

      it("calls onTimeout after `timeout` time", () => {
        const props = getProps();
        props.timeout = 2000;
        mount(<IdleWarning {...props} />);

        act(() => {
          jest.advanceTimersByTime(props.timeout - 1);
        });
        expect(props.onTimeout).not.toHaveBeenCalled();

        act(() => {
          jest.advanceTimersByTime(1);
        });
        expect(props.onTimeout).toHaveBeenCalledTimes(1);
      });
    });

    it("calls onContinue when user clicks the continue button", () => {
      const props = getProps();
      const wrapper = shallow(<IdleWarning {...props} />);
      expect(wrapper.find('[data-cy="continue"]').length).toBe(1);
      wrapper.find('[data-cy="continue"]').simulate("click");
      expect(props.onContinue).toHaveBeenCalled();
    });

    it("redirects user to Portal when user clicks the exit button", () => {
      const props = getProps();
      const wrapper = shallow(<IdleWarning {...props} />);
      expect(wrapper.find('[data-cy="exit"]').length).toBe(1);
      wrapper.find('[data-cy="exit"]').simulate("click");
      expect(props.onExit).toHaveBeenCalled();
    });

    it("adds (LM) after a Learner Mode account's name", () => {
      render(<IdleWarning {...getProps()} username="Pat Teacher" isTeacherPreviewStudent={true} />);
      // jsdom names this heading "Pat Teacher ( Learner Mode user ), ..." from the abbr's title, unlike browsers,
      // so assert its text content rather than getByRole's name option.
      expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent(/^Pat Teacher \(LM\), your session is about to expire\.$/);
      expect(screen.getByTitle("Learner Mode user").tagName).toBe("ABBR");
    });

    it("shows only the name otherwise", () => {
      render(<IdleWarning {...getProps()} username="Sam Student" />);
      expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent(/^Sam Student, your session is about to expire\.$/);
    });
  });

  describe("when user is anonymous", () => {
    const getProps = () => ({
      username: "Anonymous",
      onTimeout: jest.fn(),
      onContinue: jest.fn(),
      onExit: jest.fn(),
      timeout: 2 * 60 * 1000,
      anonymous: true
    });

    it("renders basic warning", () => {
      const props = getProps();
      const wrapper = shallow(<IdleWarning {...props} />);
      expect(wrapper.find('[data-cy="idle-warning"]').length).toBe(1);
      expect(wrapper.text()).toContain("You've been idle for too long.");
    });

    it("calls onContinue when user clicks the continue button", () => {
      const props = getProps();
      const wrapper = shallow(<IdleWarning {...props} />);
      expect(wrapper.find('[data-cy="continue"]').length).toBe(1);
      wrapper.find('[data-cy="continue"]').simulate("click");
      expect(props.onContinue).toHaveBeenCalled();
    });
  });
});
