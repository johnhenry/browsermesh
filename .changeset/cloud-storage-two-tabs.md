---
"@johnhenry/browsermesh-apps": patch
---

Two `CloudStorage` backends on the same `dbName` (two tabs of one page) no longer lose each other's entries. Each one wrote its whole manifest over what the other had stored since. A save now merges in what is stored first, by the manifest's last-write-wins rule, so a deleted key stays deleted. If both store their first object, the second uses the key that the first created instead of writing its own over it.

The read and the write are done under a Web Lock. Where a page has none (it is not a secure context), two writes at the same moment can still lose one. An open backend sees what another one stored after its own next write or a reload, as before.
