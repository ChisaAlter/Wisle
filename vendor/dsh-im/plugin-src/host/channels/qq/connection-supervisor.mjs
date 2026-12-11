import { ChannelConnectionSupervisor } from '../shared/connection-supervisor.mjs';

export class ConnectionSupervisor extends ChannelConnectionSupervisor {
  constructor(options = {}) {
    super({
      ...options,
      channel: 'qq',
      logPrefix: '[dsh-im:qq]',
    });
  }
}

export function createConnectionSupervisor(options) {
  return new ConnectionSupervisor(options);
}
