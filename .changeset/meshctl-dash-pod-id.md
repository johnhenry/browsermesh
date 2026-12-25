---
"@johnhenry/browsermesh-meshctl": patch
---

A pod id that begins with `--` (about 1 in 4096 does) is no longer read as a flag: `meshctl pods spawn <pod id>` and `--host <pod id>` take it as it is.
