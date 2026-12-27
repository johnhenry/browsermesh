---
"@johnhenry/browsermesh-apps": patch
---

An admin that opens its store again and needs long to check the grant log, for example on a slow machine, no longer gets the log several times. The time for checking a page counted as time without an answer, so it asked other admins for the same log, and the first one stopped sending. With 600 grants and a check of 16 to 30 ms each, that was 4 to 9 times the log. No message changes.
