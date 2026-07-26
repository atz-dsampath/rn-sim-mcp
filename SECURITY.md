# Security Policy

## Reporting a vulnerability

Please report vulnerabilities privately through GitHub's
[private vulnerability reporting](https://github.com/atz-dsampath/rn-sim-mcp/security/advisories/new).

Do not open a public issue for a security problem.

You should get an initial response within a week. If the report is valid, you will be credited in the advisory
unless you would rather not be.

## Supported versions

The latest published version is the supported one. This project is pre-1.0, so fixes land on the newest release
rather than being backported.

## Things that are already known, and by design

**`rn_eval` executes arbitrary JavaScript inside the running app.** That is the tool's entire purpose. It is
intended for development builds only. Pointing this server at anything other than a local dev build is outside
the threat model.

**Tool output is untrusted data.** Component names, props, accessibility labels and logs returned by these
tools include server-controlled content: user-generated text, CMS strings, API responses. If you are feeding
this into an LLM, treat all of it as data and never as instructions. Prompt injection through app content is a
realistic path here.

**Upstream servers run with your credentials.** This package spawns
[XcodeBuildMCP](https://github.com/getsentry/XcodeBuildMCP) and
[ios-simulator-mcp](https://github.com/joshuayoes/ios-simulator-mcp) as child processes, and those run builds
and shell commands as you. Their versions are pinned in `src/upstream.mjs` rather than floating on `@latest`,
so an upstream release cannot become an unreviewed code path on your machine without a deliberate bump here.

**Metro connections are restricted to local origins.** `src/cdp.mjs` refuses any non-local, non-`http:` Metro
URL, including one supplied through `METRO_URL`, so a malicious tool argument cannot turn this into a request
forger against internal hosts. If you find a way around that check, it is a real vulnerability and worth
reporting.
