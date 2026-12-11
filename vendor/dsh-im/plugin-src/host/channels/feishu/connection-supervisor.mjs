import { ChannelConnectionSupervisor } from '../shared/connection-supervisor.mjs';

/**
 * Starts bot connections only after the in-process Harness HTTP API is ready,
 * then periodically reconciles failed/offline bots. Remains dormant with zero
 * scheduled timers when no bots are configured.
 */
export class ConnectionSupervisor extends ChannelConnectionSupervisor {
  constructor(options = {}) {
    super({
      ...options,
      channel: 'feishu',
      logPrefix: '[dsh-feishu]',
    });
  }
}

export function createConnectionSupervisor(options) {
  return new ConnectionSupervisor(options);
}
