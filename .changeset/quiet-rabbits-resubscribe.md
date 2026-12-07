---
'@golevelup/nestjs-rabbitmq': minor
---

Add opt-in recovery for handler consumers cancelled by RabbitMQ. Restore the subscription and its bindings on the original channel and preserve the consumer tag.
