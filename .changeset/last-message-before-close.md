---
"@johnhenry/browsermesh-transport": patch
---

README: wait for an answer to the last message before you `close()` a WebRTC connection. A busy peer in Node can lose what was sent right before the close.
