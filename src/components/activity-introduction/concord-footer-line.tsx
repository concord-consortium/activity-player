import React from "react";

const kTermsOfUseUrl = "https://concord.org/terms-of-use/";
const kPrivacyPolicyUrl = "https://concord.org/privacy-policy/";
const kLicensingUrl = "https://concord.org/licensing/";

const links = [
  { label: "Terms of Use", url: kTermsOfUseUrl },
  { label: "Privacy Policy", url: kPrivacyPolicyUrl },
  { label: "Licensing", url: kLicensingUrl }
];

// The Concord copyright line, links, and version number. It takes no project data,
// so project admins cannot change or hide it.
export const ConcordFooterLine: React.FC = () => {
  return (
    <div className="concord-footer" data-cy="concord-footer">
      <p className="concord-footer-copyright">
        © {new Date().getFullYear()} The Concord Consortium, Inc.
      </p>
      {/* Safari does not report a list with "list-style: none" as a list to screen readers,
          so role="list" is set to make Safari report it as a list. */}
      <ul className="concord-footer-links" role="list">
        {links.map(({ label, url }) =>
          <li key={url}>
            <a href={url} target="_blank" rel="noopener noreferrer">
              {label}<span className="visually-hidden"> (opens in a new tab)</span>
            </a>
          </li>
        )}
      </ul>
      <p className="version-info" data-cy="version-info">
        {(window as any).__appVersionInfo || "(No Version Info)"}
      </p>
    </div>
  );
};
