# Local-only path discovery

**Design proposal only.** The shipped `search` command, including
`--headless`, always excludes local-only paths. A filename can itself contain
sensitive information. This proposal limits disclosure to a user-authorized
local process. A process that forwards paths to an external agent or service
is ineligible.

## Proposed contract

```sh
reflect search-local-paths --request-fd 3 --json
```

The trusted launcher supplies one request on a private inherited pipe.
The request contains the graph, folder, query, mode, limit and one-use
grant. Reject these inputs in command arguments, environment variables or
files. Disable graph discovery for this command. Start it outside the graph
and connect stdout to a private pipe owned by the approved receiver.

Successful stdout is a JSON array of ranked graph-relative Markdown paths,
for example `["finance/secure/bank.md"]` or `[]`. The command accepts only
JSON output. It omits the query, titles, snippets, scores, counts, absolute
paths, link targets and per-note diagnostics. Errors produce empty stdout
and a fixed reason code on stderr. No request or response goes to a socket,
network service, log, telemetry or the clipboard.

## Authorization

1. In a trusted local UI the user selects one graph and an exact configured
   local-only subtree, sees which local tool will receive filenames and
   grants a one-time search for a specific query, mode, limit and expiry.
   The grant covers path discovery alone. Opening a note or sharing a result
   requires separate authority.
2. The launcher passes a random capability in the request. Keep its binding
   to canonical graph, subtree, resolved target, request, caller and expiry in OS-protected
   local storage. Consume it atomically before reading any index rows.
   Never store the capability in Markdown, the graph index or a synced file.
3. Require the explicit folder and a matching grant on every call.
   Missing, expired, replayed, revoked or mismatched grants fail with
   exit `3` and `authorization_denied`. If caller identity or atomic
   consumption cannot be verified, disable this interface on that host.
   Ordinary search has no grant parameter and inherits no authorization.

## Retrieval and privacy

- Require agreement between the graph's current settings and its indexed
  local-only record. Resolve the exact authorized directory again. Validate
  one configured symlink hop with `LocalOnlyFolders::link_target` under the
  configured raw root. Reject a changed target, nested links, traversal,
  aliases escaping scope, and nested local-only scopes outside the grant.
- Use only the existing local CPU model, FTS5 and sqlite-vec. Limit candidates
  to the authorized subtree before returning any result. Project paths,
  ranks and validation metadata only. Use a dedicated path serializer.
- A local-only projection sets the private bit even for public frontmatter.
  Require a current on-disk snapshot and reclassify the original Markdown.
  Exclude explicit private or unreadable frontmatter, device-only attachment
  text, missing or evicted notes and stale hashes. If the folder alone cannot
  account for a restriction, withhold the path. Unknown policy fails closed.
- Test replay, folder and graph substitution, changed links, mixed privacy
  flags, unreadable metadata, stale files and no matches. On both success
  and denial, verify that sensitive markers never appear in the process
  arguments, environment, logs or stderr. Ordinary CLI commands must still
  exclude all local-only paths.
