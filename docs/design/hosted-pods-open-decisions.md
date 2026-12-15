# Hosted pods: open decisions

Status: **Partly built** (decisions 1 to 4 are settled and built; 5 and 6 are open).

The state, options and recommendation for each open hosted-pods item were moved to a comment on
[#185](https://github.com/johnhenry/browsermesh/issues/185#issuecomment-7740388567) (2026-12-15). This page keeps the
numbering that code comments and [`../hosted-pods.md`](../hosted-pods.md) refer to.

| # | Item | State |
| --- | --- | --- |
| 1 | Durable Object hibernation (isolate lane) | Decided 2026-11-25: cold boot is the sleep (option B), built in process; the wake time on a deployed Worker is not measured. See [4.4 Hibernation](../hosted-pods.md#44-hibernation-cold-boot-as-sleep). |
| 2 | Publishing `@johnhenry/browsermesh-meshctl` | Decided 2026-11-25 and done: published, with one real run over `--wsh-relay`; `--signaling` and VMM-backed hosts are unrun. |
| 3 | The MV3 extension spike | Decided 2026-11-25 and done: the spike was removed; what was learned is in [`../hosted-pods.md`](../hosted-pods.md#what-was-learned-from-the-mv3-extension-spike). |
| 4 | Accepting an unauthenticated relay path | Not accepted: the sealed link exists and `meshctl` uses it. |
| 5 | Deploying the isolate lane | Open: nothing is deployed; the recommendation is the `isolated-vm` runtime in a Node host first. |
| 6 | The microVM guest's Node version | Open until the first boot on a KVM host; the recommendation is Alpine 3.23. |

The checklist for a KVM host that used to head `hosted-pods.md` moved to
[#221](https://github.com/johnhenry/browsermesh/issues/221#issuecomment-7740389162); the commands are in
[`../runbook-firecracker-kvm.md`](../runbook-firecracker-kvm.md).
