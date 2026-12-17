# Security Policy

## Security Boundaries

`@pianner/dsh-antigravity-acp` is a **pure official `agy acp` integration plugin** for DeepSeek Harness:

- **No credential management or OAuth proxying**: This plugin never reads, stores, or transmits Google OAuth tokens and never proxies Google APIs. Authentication is handled exclusively by the official `agy` CLI outside DSH.
- **Loopback-only MCP bridges**: `dsh_tools` and `dsh_subagents` bind strictly to `127.0.0.1` with per-session random Bearer tokens and timing-safe comparison.
- **Localhost deployment guard**: ACP execution is restricted to localhost DSH deployments.

## Supported Versions

| Version | Supported |
| --- | --- |
| `0.1.x` | Yes |
| `0.2.x` (planned) | Yes |

## Reporting a Vulnerability

Please **do not** open a public GitHub issue for security vulnerabilities.
Use GitHub's **Private Vulnerability Reporting** (Security Advisories) on this repository to report issues confidentially. We aim to acknowledge reports within 48 hours.
