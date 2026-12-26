---
"@johnhenry/browsermesh-ingress": patch
---

`stop({ graceMs })` of `serveHttpOnMesh()` now waits, within the grace, until the ingress has the last answers and its visitors have read them. Before, it waited only until they had been sent, so closing the connections right after it lost them and the visitor got no answer.

The pod asks the ingress with a new request, `bye`, on the `http` channel. An ingress with an older release does not know it, and its refusal confirms that the answers have arrived. A pod with an older release works with a new ingress as before.
