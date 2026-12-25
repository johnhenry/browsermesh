---
"@johnhenry/browsermesh-meshctl": patch
---

When no host answers, `meshctl hosts` now says why on stderr, as every other failed command does: `{ ok: false, error: { code, message } }`, with each host's reason in `message`. `code` is the one the hosts share, or `EUNKNOWN` when they failed in different ways. Before, stderr was empty. The document on stdout and the exit code are unchanged. A script that reads stdout and stderr as one stream now gets two documents in this case.
