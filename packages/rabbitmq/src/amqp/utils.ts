import { Options } from 'amqplib';
import { RabbitMQUriConfig } from '../rabbitmq.interfaces';

/**
 * Topic exchange rules: `*` matches exactly one word, `#` matches zero or more words
 */
function matchesWords(words: string[], pattern: string[]): boolean {
  let word = 0;
  let position = 0;
  let lastHash = -1;
  let lastHashWord = 0;

  while (word < words.length) {
    if (pattern[position] === '#') {
      lastHash = position++;
      lastHashWord = word;
    } else if (pattern[position] === '*' || pattern[position] === words[word]) {
      position++;
      word++;
    } else if (lastHash !== -1) {
      // let the last `#` take one more word and try again
      position = lastHash + 1;
      word = ++lastHashWord;
    } else {
      return false;
    }
  }

  while (pattern[position] === '#') position++;
  return position === pattern.length;
}

export function matchesRoutingKey(
  routingKey: string,
  pattern: string[] | string | undefined,
): boolean {
  // An empty string is a valid pattern therefore
  // we should only exclude null values and empty array
  if (pattern === undefined || (Array.isArray(pattern) && pattern.length === 0))
    return false;

  const patterns = Array.isArray(pattern) ? pattern : [pattern];
  // an empty routing key has no words
  const words = routingKey === '' ? [] : routingKey.split('.');
  for (const p of patterns) {
    if (routingKey === p) return true;
    if (matchesWords(words, p.split('.'))) return true;
  }

  return false;
}

/**
 * Validates a rabbitmq uri
 * @see https://www.rabbitmq.com/docs/uri-spec#the-amqps-uri-scheme
 * @param uri
 * @returns
 */
export const validateRabbitMqUris = (uri: string[]) => {
  for (const u of uri) {
    const rmqUri = new URL(u);

    if (!rmqUri.protocol.startsWith('amqp')) {
      throw new Error('RabbitMQ URI protocol must start with amqp or amqps');
    }
  }
};

export const converUriConfigObjectsToUris = (
  uri: RabbitMQUriConfig | RabbitMQUriConfig[],
): string[] => {
  const uris = [uri].flat();

  return uris.map((u) => {
    if (typeof u == 'string') return u;
    return amqplibUriConfigToUrl(u);
  });
};

const amqplibUriConfigToUrl = ({
  hostname,
  username,
  password,
  frameMax,
  heartbeat,
  vhost,
  protocol = 'amqp',
  port = 5672,
}: Options.Connect): string => {
  if (!hostname) {
    throw new Error("Configuration object must contain a 'hostname' key.");
  }

  const auth =
    username && password
      ? `${encodeURIComponent(username)}:${encodeURIComponent(password)}@`
      : '';

  const params = new URLSearchParams();
  if (frameMax) params.set('frameMax', frameMax.toString());
  if (heartbeat) params.set('heartbeat', heartbeat.toString());

  return `${protocol}://${auth}${hostname}:${port}${vhost ?? ''}${params.size == 0 ? '' : `?${params.toString()}`}`;
};
