import { connect, type IClientOptions, type IClientPublishOptions, type IClientSubscribeOptions, type ISubscriptionGrant, type ISubscriptionMap, type MqttClient } from 'mqtt';

/*
 * Promise wrappers for the mqtt 4 callback API. mqtt 5 has connectAsync and
 * the *Async methods built in, but it needs Node 16+, and the project runs on
 * Node 12.
 */

/** Connects and resolves on the first CONNACK. Rejects and closes the client if the first attempt fails. */
export function connectAsync(url: string, opts: IClientOptions = {}): Promise<MqttClient> {
  return new Promise((resolve, reject) => {
    const client = connect(url, opts);
    const onConnect = () => {
      client.removeListener('error', onError);
      resolve(client);
    };
    const onError = (err: Error) => {
      client.removeListener('connect', onConnect);
      client.end(true);
      reject(err);
    };
    client.once('connect', onConnect);
    client.once('error', onError);
  });
}

export function endAsync(client: MqttClient, force = false): Promise<void> {
  return new Promise((resolve) => {
    client.end(force, {}, () => resolve());
  });
}

export function publishAsync(client: MqttClient, topic: string, message: string | Buffer, opts: IClientPublishOptions = {}): Promise<void> {
  return new Promise((resolve, reject) => {
    client.publish(topic, message, opts, (err) => (err ? reject(err) : resolve()));
  });
}

export function subscribeAsync(client: MqttClient, topic: string | string[] | ISubscriptionMap, opts: IClientSubscribeOptions = { qos: 0 }): Promise<ISubscriptionGrant[]> {
  return new Promise((resolve, reject) => {
    const done = (err: Error | null, granted: ISubscriptionGrant[]) => (err ? reject(err) : resolve(granted));
    // A subscription map carries its own QoS per topic, and mqtt 4 takes no options with it.
    if (typeof topic === 'string' || Array.isArray(topic)) client.subscribe(topic, opts, done);
    else client.subscribe(topic, done);
  });
}
