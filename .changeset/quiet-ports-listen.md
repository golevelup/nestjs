---
'@golevelup/nestjs-rabbitmq': patch
---

fix(rabbitmq): use port 5671 for `amqps`, and keep a username or password given on its own instead of connecting as guest, when `uri` is a config object
