# Security policy

MDTicket runs coding agents on your machine and can push branches and merge pull requests in your repositories, so security reports matter here.

## Reporting a vulnerability

Report it privately through [GitHub's private vulnerability reporting](https://github.com/luizlahr/MDTicket/security/advisories/new). Please don't open a public issue for a security problem.

Include what you found, how to reproduce it, and what an attacker could do with it. You'll get a reply within a week. Once a fix ships, the advisory is published with credit to you, unless you'd rather stay anonymous.

## Supported versions

Only the latest version on `main` receives fixes.

## Scope

In scope: the plugin, the `mdticket` CLI, the MCP server, the board server, the runner and the prebuilt bundle in `plugin/dist`. Out of scope: vulnerabilities in Claude Code, `gh` or other tools MDTicket calls, which go to their own maintainers.
