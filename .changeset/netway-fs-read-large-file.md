---
"@johnhenry/browsermesh-netway": patch
---

`FsServiceBackend` reads files of about 120 KB and more. Before, `read` failed with "Maximum call stack size exceeded".
