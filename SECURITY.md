# Security Policy

## Local-First Security Model

Opera Music is designed to run **locally on your own machine** with zero cloud accounts or telemetry:

- **Loopback by default:** The Express server binds `127.0.0.1` and the Python download sidecar binds `127.0.0.1`.
- **Host & Origin gate:** Both services enforce strict `Host` and `Origin` checks. LAN sharing (`OPERA_HOST=0.0.0.0`) still rejects foreign hostnames to defend against DNS-rebinding attacks.
- **Path & Zip-Slip Jails:**
  - Audio and cover routes resolve file paths exclusively from SQLite records, never from raw user-supplied paths.
  - Staged downloads are jailed under `data/unstream-jobs/` before finalization.
  - Backup zip extraction is zip-slip jailed under `data/` and validates `manifest.json` before touching live files.
- **Upload Validation:** Cover uploads enforce a 25 MB streaming cap and validate both MIME type and binary magic bytes (`415` on active payloads such as SVG).
- **Content Security Policy:** Responses carry `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`, `frame-ancestors 'none'`, and a strict CSP.

## Supported Versions

| Version | Supported |
|---|---|
| `1.9.x` | Yes |
| `< 1.9.0` | Upgrade to latest `1.9.x` |

## Reporting a Vulnerability

If you discover a security vulnerability, please **do not** open a public issue with exploit details. Report it privately through GitHub Security Advisories on the repository:

https://github.com/Yorunuito/Opera-Music/security/advisories/new
