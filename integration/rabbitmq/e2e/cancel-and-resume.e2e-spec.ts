import {
  AmqpConnection,
  RabbitMQModule,
  RpcTimeoutError,
} from '@golevelup/nestjs-rabbitmq';
import { INestApplication, LoggerService } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { createMock } from '@golevelup/ts-jest';
import { randomUUID } from 'node:crypto';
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

  let app: INestApplication;
  let amqpConnection: AmqpConnection;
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
  });

  afterAll(async () => {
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

  it('restores a broker-cancelled shared RPC consumer on its original channel', async () => {
    const target = `broker-cancel-${randomUUID()}`;
    const sibling = `${target}-sibling`;
    const queueOptions = { expires: 60_000 };
    const { consumerTag } = await amqpConnection.createRpc(
      async () => 'first',
      {
        exchange,
        queue: target,
        routingKey: target,
        queueOptions,
      },
    );
    await amqpConnection.createRpc(async () => 'second', {
      exchange,
      queue: target,
      routingKey: `${target}-second`,
      queueOptions,
    });
    await amqpConnection.createRpc(async () => 'sibling', {
      exchange,
      queue: sibling,
      routingKey: sibling,
      queueOptions,
    });

    const request = (routingKey: string, timeout = 1000) =>
      amqpConnection.request<string>({ exchange, routingKey, timeout });
    const subscriberChannel = amqpConnection.channel;
    const cancelOnBroker = subscriberChannel.cancel.bind(subscriberChannel);
    const cancel = jest.spyOn(subscriberChannel, 'cancel');
    const operator = await amqplib.connect(uri);
    try {
      const channel = await operator.createChannel();
      await expect(request(target)).resolves.toBe('first');
      await expect(request(sibling)).resolves.toBe('sibling');
      const manualResume = new Promise<string | null>((resolve) => {
        cancel.mockImplementationOnce((tag) => {
          resolve(amqpConnection.resumeConsumer(tag));
          return cancelOnBroker(tag);
        });
      });
      await channel.deleteQueue(target, { ifEmpty: true });

      await expect(request(sibling)).resolves.toBe('sibling');
      // Allow the first request to race with redeclaration of the deleted queue.
      const recovered = request(target, 500).catch((error) => {
        if (!(error instanceof RpcTimeoutError)) throw error;
        return request(target);
      });
      await expect(Promise.all([recovered, manualResume])).resolves.toEqual([
        'first',
        consumerTag,
      ]);
      await expect(request(`${target}-second`)).resolves.toBe('second');
      expect(amqpConnection.channel).toBe(subscriberChannel);
      expect((await channel.checkQueue(target)).consumerCount).toBe(1);

      // The original tag stays usable, including for manual cancellation.
      await amqpConnection.cancelConsumer(consumerTag);
      expect((await channel.checkQueue(target)).consumerCount).toBe(0);
    } finally {
      cancel.mockRestore();
      await operator.close();
    }
  });
});
