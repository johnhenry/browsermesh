---
"@johnhenry/browsermesh-sync": minor
---

`MeshFileTransfer` cuts files into chunks of 128 KiB by default, not 256 KiB. A chunk of 256 KiB in base64 is larger than one message over WebRTC can be. The chunk ids of an offer differ from those of earlier releases for the same file; an offer carries its own list, so transfers between releases work. Pass `chunkSize: 256 * 1024` to keep the old size. (#565)
