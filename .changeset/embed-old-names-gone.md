---
"@johnhenry/browsermesh-embed": minor
---

**Breaking:** two names from earlier releases, deprecated until now, are removed.

- The `ClawserEmbed` export is gone. Import `BrowsermeshEmbed` or `EmbeddedPod` instead; all three were the same class.
- With no `containerId`, the widget renders only into `#browsermesh`. It no longer falls back to an element with the id `clawser`. Rename the element, or pass `containerId: 'clawser'`. A page that does neither gets no widget and no error, as with any missing container.
