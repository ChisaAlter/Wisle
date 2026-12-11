import { ChannelConnectionSupervisor } from '../shared/connection-supervisor.mjs';

export class ConnectionSupervisor extends ChannelConnectionSupervisor {
  constructor(options = {}) {
    super({
      ...options,
      channel: 'weixin',
      logPrefix: '[dsh-weixin]',
      unitLabel: 'accounts',
    });
  }
}

export function createConnectionSupervisor(options) {
  return new ConnectionSupervisor(options);
}
