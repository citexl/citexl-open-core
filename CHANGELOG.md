# Changelog

All notable changes to CiteXL Open Core are listed here, newest first. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## [Unreleased]

### Added
- Concurrent sign-in limit: an account can be signed in on up to three devices. A fourth sign-in is refused with the list of devices, and the person can choose to log out the other devices and continue. Parallel sign-ins can never exceed the limit.
- Community files: contributing guide, code of conduct, security policy, issue and pull request templates, and documents describing the features and the licence.

### Changed
- The default session limit is now three devices (it was one). Set `MAX_SESSIONS_PER_USER` to change it, or to `0` for no limit.

## [0.1.0] - initial release

### Added
- First public release of the open core: accounts and sign-in (email and password, multi-factor authentication, Google and Microsoft), organisations with roles, scoped API keys, the billing scaffold, the website crawler, the REST API and the MCP endpoint.
- Apache-2.0 licence, notice file and third-party licence list.
