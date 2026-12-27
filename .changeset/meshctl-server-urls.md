---
"@johnhenry/browsermesh-meshctl": patch
"@johnhenry/browsermesh-transport": patch
---

`meshctl` refuses a `--signaling` or `--relay` address with a wrong scheme or a `#` part as a usage error (exit 2) that names the option, as `--wsh-relay` did for a wrong scheme. Usage errors about a server address name only its scheme and host.
