---
'@golevelup/nestjs-rabbitmq': minor
---

Allow `RabbitMQModule.forRoot`/`forRootAsync` to be declared as global via a `global` option, instead of having to spread the returned module and set `global: true` manually.
