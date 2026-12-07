import {
  AmqpConnection,
  RabbitMQModule,
  RpcTimeoutError,
} from '@golevelup/nestjs-rabbitmq';
import { INestApplication, LoggerService } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { createMock } from '@golevelup/ts-jest';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import * as amqplib from 'amqplib';
import { getRabbitMQUri } from './utils';

const exchange = 'testCancelAndResumeExchange';
const queue = 'testCancelAndResumeQueue';
const routingKey1 = 'testCancelAndResumeRoute1';

describe('Rabbit Cancel and Resume', () => {
  const customLogger = createMock<LoggerService>({
    warn: jest.fn(),
  });

  const uri = getRabbitMQUri();
  const sharedQueue = `broker-cancel-${randomUUID()}`;
  const queueOptions = { expires: 60_000 };
  const overlapQueue = `broker-cancel-resume-${randomUUID()}`;
  const configuredExchange = 'amq.direct';

  let app: INestApplication;
  let amqpConnection: AmqpConnection;
  let operator: amqplib.ChannelModel;
  let operatorChannel: amqplib.Channel;
  beforeAll(async () => {
    const moduleFixture = await Test.createTestingModule({
      providers: [],
      imports: [
        RabbitMQModule.forRoot({
          exchanges: [
            {
              name: exchange,
              type: 'topic',
            },
          ],
          queues: [sharedQueue, overlapQueue].map((name) => ({
            name,
            exchange: configuredExchange,
            routingKey: name,
            options: queueOptions,
          })),
          channels: { left: {}, right: {} },
          uri,
          recoverFromBrokerCancellation: true,
          connectionInitOptions: { wait: true, reject: true, timeout: 3000 },
          logger: customLogger,
        }),
      ],
    }).compile();

    app = moduleFixture.createNestApplication();
    amqpConnection = app.get<AmqpConnection>(AmqpConnection);
    await amqpConnection.channel.assertQueue(queue);
    await app.init();
    operator = await amqplib.connect(uri);
    operatorChannel = await operator.createChannel();
  });

  afterAll(async () => {
    await operator?.close();
    await app?.close();
  });

  beforeEach(() => {
    jest.resetAllMocks();
  });

  it('should allow for a ConsumerTag to cancel and resume a subscription', async () => {
    const subscriptionCallback = jest.fn();
    const { consumerTag } = await amqpConnection.createSubscriber(
      (msg) => subscriptionCallback(msg),
      {
        exchange,
        routingKey: [routingKey1],
        queue: queue,
      },
      'testingCallback',
    );
    // Make sure the subscription is functional
    await amqpConnection.publish(exchange, routingKey1, `manual-testMessage-1`);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(subscriptionCallback).toHaveBeenCalledWith(`manual-testMessage-1`);
    subscriptionCallback.mockReset();
    // Perform cancel using consumer tag
    await amqpConnection.cancelConsumer(consumerTag);
    await new Promise((resolve) => setTimeout(resolve, 50));
    // Make sure published messages are not received by the canceled consumer
    await amqpConnection.publish(exchange, routingKey1, `manual-testMessage-2`);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(subscriptionCallback).not.toHaveBeenCalled();
    subscriptionCallback.mockReset();
    // Resume the consumer
    await amqpConnection.resumeConsumer(consumerTag);
    await new Promise((resolve) => setTimeout(resolve, 50));
    // Make sure the subscription was reestablished
    await amqpConnection.publish(exchange, routingKey1, `manual-testMessage-3`);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(subscriptionCallback).toHaveBeenCalledWith(`manual-testMessage-3`);
  });

  const request = (
    routingKey: string,
    viaExchange = exchange,
    timeout = 1000,
  ) =>
    amqpConnection.request<string>({
      exchange: viaExchange,
      routingKey,
      timeout,
    });

  const consumerCount = async (queue: string) =>
    (await operatorChannel.checkQueue(queue)).consumerCount;

  // A request sent immediately after deletion can arrive before the new binding.
  const requestAfterDeletion = (routingKey: string) =>
    request(routingKey, exchange, 500).catch((error) => {
      if (!(error instanceof RpcTimeoutError)) throw error;
      return request(routingKey);
    });

  it('restores handler and module bindings for a broker-cancelled shared RPC consumer', async () => {
    const sibling = `${sharedQueue}-sibling`;
    const { consumerTag } = await amqpConnection.createRpc(
      async () => 'first',
      {
        exchange,
        queue: sharedQueue,
        routingKey: sharedQueue,
        queueOptions,
      },
    );
    await amqpConnection.createRpc(async () => 'second', {
      exchange,
      queue: sharedQueue,
      routingKey: `${sharedQueue}-second`,
      queueOptions,
    });
    await amqpConnection.createRpc(async () => 'sibling', {
      exchange,
      queue: sibling,
      routingKey: sibling,
      queueOptions,
    });

    const subscriberChannel = amqpConnection.channel;
    await expect(request(sharedQueue, configuredExchange)).resolves.toBe(
      'first',
    );
    await expect(request(sibling)).resolves.toBe('sibling');
    await operatorChannel.deleteQueue(sharedQueue, { ifEmpty: true });

    await expect(request(sibling)).resolves.toBe('sibling');
    await expect(requestAfterDeletion(sharedQueue)).resolves.toBe('first');
    await expect(request(`${sharedQueue}-second`)).resolves.toBe('second');
    await expect(request(sharedQueue, configuredExchange)).resolves.toBe(
      'first',
    );
    expect(amqpConnection.channel).toBe(subscriberChannel);
    await expect(consumerCount(sharedQueue)).resolves.toBe(1);

    await amqpConnection.cancelConsumer(consumerTag);
    await expect(consumerCount(sharedQueue)).resolves.toBe(0);
  });

  it('joins broker recovery when a cancel listener immediately resumes the consumer', async () => {
    const { consumerTag } = await amqpConnection.createRpc(async () => 'ok', {
      queue: overlapQueue,
      exchange,
      routingKey: overlapQueue,
      queueOptions,
    });
    await expect(request(overlapQueue, configuredExchange)).resolves.toBe('ok');

    const resumed = new Promise<string | null>((resolve) => {
      amqpConnection.channel.once('cancel', ({ consumerTag: tag }) => {
        resolve(amqpConnection.resumeConsumer(tag));
      });
    });
    await operatorChannel.deleteQueue(overlapQueue, { ifEmpty: true });

    await expect(resumed).resolves.toBe(consumerTag);
    await expect(request(overlapQueue, configuredExchange)).resolves.toBe('ok');
    await expect(consumerCount(overlapQueue)).resolves.toBe(1);
  });

  it('keeps the consumer paused and reports why broker recovery stopped after a manual cancellation', async () => {
    const queue = `broker-cancel-pause-${randomUUID()}`;
    const { consumerTag } = await amqpConnection.createRpc(async () => 'ok', {
      queue,
      queueOptions,
    });

    const cancelled = once(amqpConnection.channel, 'cancel');
    const deletion = operatorChannel.deleteQueue(queue);
    await cancelled;
    // Join the pending recovery while it is waiting for the broker.
    const recovery = amqpConnection.resumeConsumer(consumerTag);
    await amqpConnection.cancelConsumer(consumerTag);
    await deletion;

    const restoredTag = await recovery;
    const { consumerCount } = await operatorChannel.assertQueue(
      queue,
      queueOptions,
    );
    await operatorChannel.deleteQueue(queue);
    expect(restoredTag).toBeNull();
    expect(consumerCount).toBe(0);
    const stopLog = customLogger.debug?.mock.calls.find(([message]) =>
      /manual|application/i.test(message),
    )?.[0];
    expect(stopLog).toContain(queue);
    expect(stopLog).toContain(consumerTag);
  });

  it('recovers the cancelled consumer when another channel uses the same tag', async () => {
    const consumerTag = `shared-tag-${randomUUID()}`;
    const queueFor = (channel: string) => `${consumerTag}-${channel}`;
    for (const channel of ['left', 'right']) {
      const queue = queueFor(channel);
      const consumer = await amqpConnection.createRpc(async () => channel, {
        exchange,
        queue,
        routingKey: queue,
        queueOptions: {
          ...queueOptions,
          channel,
          consumerOptions: { consumerTag },
        },
      });
      expect(consumer.consumerTag).toBe(consumerTag);
      await expect(request(queue)).resolves.toBe(channel);
    }

    const { left, right } = amqpConnection.channels;
    await operatorChannel.deleteQueue(queueFor('left'), { ifEmpty: true });
    await expect(request(queueFor('right'))).resolves.toBe('right');
    await expect(requestAfterDeletion(queueFor('left'))).resolves.toBe('left');
    expect(amqpConnection.channels.left).toBe(left);
    expect(amqpConnection.channels.right).toBe(right);

    // Tag-only cancellation still addresses the last registered consumer.
    await amqpConnection.cancelConsumer(consumerTag);
    await expect(consumerCount(queueFor('right'))).resolves.toBe(0);
    await expect(request(queueFor('left'))).resolves.toBe('left');
  });
});
