---
"@johnhenry/browsermesh-egress": patch
---

The fetch form refuses a URL, or a redirect to one, that names port 0 (`http://host:0/`) with `bad-destination`, as `connect` and `udp` do. Before, such a request was judged by its grant and then failed to connect.
