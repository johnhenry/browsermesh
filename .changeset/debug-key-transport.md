---
"@johnhenry/browsermesh-transport": minor
---

**Breaking:** the deprecated `clawser_debug` localStorage key no longer turns on the debug log of caught errors. Set `browsermesh_debug` to `'true'` instead. The `clawserDebug` global, an alias of `browsermeshDebug`, is removed too, and `browsermeshDebug.disable()` no longer clears the old key.
