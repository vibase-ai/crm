---
'@vibase/server-d1': patch
---

The deploy names the connector contracts it reads in one place and refuses a connector written for another one with a message that says which side to upgrade: a newer contract says to upgrade `vibase-server`, an older or unknown one says to install a version of the connector written for a contract this server reads. The official connectors (`@vibase/connector-sandbox`, `@vibase/connector-tally`) now have versions of their own and the kit as a peer dependency, so a server release no longer republishes them.
