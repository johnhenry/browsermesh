---
"@johnhenry/browsermesh-apps": patch
---

`createPodHostService()` asks for every event of a pod whether the requester may have it: it must still hold a verb on the host, and own the pod or hold a verb on the pod itself. A requester that asks for a name with no pod, or whose `spawn` is refused because the name is taken, gets no events of the pod that somebody else has or later starts under that name. When a name is used again, its earlier owner has no part in the new pod while it starts either. Of two spawns of one name at the same time the second is refused with `EEXIST`. A driver whose `status()` fails with anything but `ENOENT` makes the request fail.
