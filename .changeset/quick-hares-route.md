---
'@golevelup/nestjs-rabbitmq': patch
---

fix(rabbitmq): match the words after a `#` wildcard when picking the RPC handler for a routing key

A handler with a pattern like `#.created` no longer accepts every message in its queue. Messages that don't match are nacked, as with any other pattern.
